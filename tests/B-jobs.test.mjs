// SPDX-License-Identifier: Apache-2.0
/** @file Checks whole jobs of each kind against the fake agy: fan-out reviews, gate slot waits and waiters, write serialization, conversation drivers, the transfer lease and the run budget. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { GATE_PROMPT_ASSET, GATE_SCHEMA_ASSET, MESSAGE_FILE } from '../plugins/agy/scripts/lib/kind-gate.mjs';
import { CONTINUE_PROMPT_ASSET } from '../plugins/agy/scripts/lib/kind-task.mjs';
import { launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { writeDefault } from '../plugins/agy/scripts/lib/state-defaults.mjs';
import { releaseLease, takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { POSIX, SESSION, bRuntime, launchReview, namesIn, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { assistantLine, commandLine, fakeConfigDir, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { COMPANION, alive, jobDirs, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const FAST = Object.freeze({ heartbeatMs: 200, 'census.otherMs': 1000, interruptGraceMs: 1000, terminateGraceMs: 800, descendantGraceMs: 800, containmentWaitMs: 1500, pipeDrainMs: 1000 });
const CONVERSATION = '0a0b0c0d-0e0f-4a1b-8c2d-3e4f5a6b7c8d';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Puts the environment of a runtime into the test process for the launches that this test starts directly, and restores it after the test.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {Record<string, string>} env - The variables to set.
 */
const useEnv = (t, env) => {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
};

const workspaceOf = (runtime) => workspaceKey(runtime.repo);

// WHY: a direct launch spawns its worker with the environment of the test process, so the runtime variables go there first.
const launchDirect = (t, runtime, request, { assets, files = [], extra = {} }) => {
  useEnv(t, { ...runtime.env, ...extra });
  openRoot(runtime.stateRoot, { create: true });
  const workspace = workspaceOf(runtime);
  return launch({ stateRoot: runtime.stateRoot, workspace: { root: workspace.root, key: workspace.key }, request, assets, files, companionPath: COMPANION });
};

const taskRequest = (runtime, { profile, followUp = null }) => {
  const workspace = workspaceOf(runtime);
  return {
    schemaVersion: 1,
    kind: 'task',
    sessionId: SESSION,
    workspaceKey: workspace.key,
    workspaceRoot: workspace.root,
    flags: {},
    rawArguments: 'fix it',
    model: null,
    effort: null,
    write: profile === 'task-write',
    resume: followUp?.conversationId ?? null,
    wait: false,
    profile,
    createdAt: new Date().toISOString(),
    followUp,
    taskText: 'fix it',
    cwd: workspace.root,
  };
};

const TASK_ASSETS = [{ name: CONTINUE_PROMPT_ASSET, content: readPromptTemplate('task-continue') }];
const WRITE_ASSETS = [...TASK_ASSETS, { name: 'write-task.md', content: readPromptTemplate('write-task') }];
const READ_ASSETS = [...TASK_ASSETS, ...['read-only-task', 'tool-rules-denied', 'tool-rules-sandboxed'].map((name) => ({ name: `${name}.md`, content: readPromptTemplate(name) }))];

const MESSAGE = 'Done with the change.';
const gateRequest = (runtime, waiter) => {
  const workspace = workspaceOf(runtime);
  return {
    schemaVersion: 1,
    kind: 'gate',
    sessionId: SESSION,
    workspaceKey: workspace.key,
    workspaceRoot: workspace.root,
    placement: 'hook',
    window: { baseCommit: null, head: null, paths: [{ path: 'src/calc.js', status: '??', digest: 'd', flag: null }], jobPaths: [], note: 'no mark', hash: 'window-hash' },
    windowHash: 'window-hash',
    waiter,
    failurePolicy: 'block',
    deadline: new Date(Date.now() + 720_000).toISOString(),
    message: { size: Buffer.byteLength(MESSAGE), digest: sha256(MESSAGE) },
    findings: [],
    posture: { promptId: null, backgroundTasks: null, permissionMode: null },
    profile: 'review-read-only',
    createdAt: new Date().toISOString(),
  };
};

const GATE_LAUNCH = Object.freeze({
  assets: [
    { name: GATE_PROMPT_ASSET, content: readPromptTemplate('stop-review-gate') },
    { name: GATE_SCHEMA_ASSET, content: `${JSON.stringify(readSchema('stop-gate-output'), null, 2)}\n` },
  ],
  files: [{ name: MESSAGE_FILE, content: MESSAGE }],
});

const ownIdentity = async (pid) => {
  for (let tries = 0; tries < 40; tries += 1) {
    const found = await identity(pid);
    if (found) return { pid: found.pid, startedAt: found.startedAt, command: found.command };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no identity for ${pid}`);
};

const holdRunSlots = async (t, runtime) => {
  const holder = await ownIdentity(process.pid);
  const slots = [1, 2, 3].map((key) => ({ kind: 'run-slot', workspaceKey: 'held-0000000000000000', key }));
  slots.forEach((resource, at) => {
    assert.ok(takeLease(runtime.stateRoot, resource, { jobId: `review-held-00000${at}`, reaperId: null, sessionId: null, workspaceKey: 'held-0000000000000000', holder }).taken);
  });
  const release = () => slots.forEach((resource) => releaseLease(runtime.stateRoot, resource, holder));
  t.after(release);
  return release;
};

/**
 * Samples the live agy processes of a set of job folders until each job is terminal.
 *
 * @param {string[]} dirs - The job folders.
 * @param {(dir: string) => void} [onSample] - Reads further facts at each sample.
 * @returns {{peak: number, stop: () => void}} The highest count of live agy processes at once, and the stop of the sampler.
 */
const sampleAgy = (dirs, onSample = () => {}) => {
  const seen = { peak: 0 };
  const timer = setInterval(() => {
    const live = dirs.map((dir) => readJson(join(dir, 'state.json'))?.agy?.pid).filter((pid) => pid && alive(pid));
    seen.peak = Math.max(seen.peak, live.length);
    dirs.forEach(onSample);
  }, 20);
  return { get peak() { return seen.peak; }, stop: () => clearInterval(timer) };
};

test('E27: a review step with subagent_info that reaches DONE ends degraded, fanout_unverified', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e27-fanout' });
  const { dir } = launchReview(runtime);
  const result = await terminalResult(dir);
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.slot], ['degraded', 'fanout_unverified', '5a']);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('E28: a stop-gate job that finds every run slot held for 2 s fails with parallel_cap', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/review-schema-sp07', mode: null, shorter: FAST });
  await holdRunSlots(t, runtime);
  const waiter = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)', runtime.base], { stdio: 'ignore', detached: true });
  waiter.unref();
  runtime.extraPids.push(waiter.pid);
  const started = Date.now();
  const { jobDir } = launchDirect(t, runtime, gateRequest(runtime, await ownIdentity(waiter.pid)), GATE_LAUNCH);
  const result = await terminalResult(jobDir);
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.slot], ['failed', 'parallel_cap', '1a']);
  assert.equal(result.supervision.leaseWait.bound, 'gate_slot');
  assert.ok(result.supervision.leaseWait.waitedMs >= 2000, `waited ${result.supervision.leaseWait.waitedMs} ms`);
  assert.ok(Date.parse(result.completedAt) - started < 10_000, 'the gate job ends soon after its 2 s slot wait');
  assert.equal(result.facts, null, 'no agy process started');
  process.kill(waiter.pid, 'SIGKILL');
  assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
});

test('IT6 check Waiter watch (worker part): a killed Stop entry ends its gate job in one heartbeat, no cancel.json', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: { ...FAST, quietThresholdMs: 60_000 } });
  const waiter = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)', runtime.base], { stdio: 'ignore', detached: true });
  waiter.unref();
  runtime.extraPids.push(waiter.pid);
  const { jobDir } = launchDirect(t, runtime, gateRequest(runtime, await ownIdentity(waiter.pid)), GATE_LAUNCH);
  assert.ok(await waitFor(() => readJson(join(jobDir, 'state.json'))?.phase === 'review', 15_000), 'the gate run sent its prompt');
  const killedAt = Date.now();
  process.kill(waiter.pid, 'SIGKILL');
  const result = await terminalResult(jobDir);
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.slot], ['failed', 'gate_abandoned', '7:gate_abandoned']);
  assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.source], ['gate_abandoned', 'waiter']);
  assert.ok(Date.parse(result.supervision.stop.at) - killedAt < 2 * FAST.heartbeatMs + 1000, 'the stop follows within one heartbeat and its identity read');
  assert.equal(existsSync(join(jobDir, 'cancel.json')), false);
  assert.deepEqual(readJson(join(jobDir, 'drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
});

test('IT3 check Write serialization: two write tasks never run agy at once; the second waits', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/D-t1-inside-write', mode: null, shorter: FAST });
  const first = launchDirect(t, runtime, taskRequest(runtime, { profile: 'task-write' }), { assets: WRITE_ASSETS, extra: { FAKE_AGY_DELAY_MS: '250' } });
  const second = launchDirect(t, runtime, taskRequest(runtime, { profile: 'task-write' }), { assets: WRITE_ASSETS, extra: { FAKE_AGY_DELAY_MS: '250' } });
  const waited = new Set();
  const sampler = sampleAgy([first.jobDir, second.jobDir], (dir) => {
    if (readJson(join(dir, 'state.json'))?.waitingFor?.lease === 'write-slot') waited.add(dir);
  });
  t.after(sampler.stop);
  const results = [await terminalResult(first.jobDir), await terminalResult(second.jobDir)];
  sampler.stop();
  assert.deepEqual(results.map((result) => result.outcome.state), ['completed', 'completed']);
  assert.equal(sampler.peak, 1, 'one agy process at a time');
  assert.equal(waited.size, 1, 'exactly one job waited for the write slot');
  const [early, late] = [first.jobDir, second.jobDir].toSorted((left, right) => Date.parse(readJson(join(left, 'state.json')).agy.spawnedAt) - Date.parse(readJson(join(right, 'state.json')).agy.spawnedAt));
  assert.ok(Date.parse(readJson(join(late, 'state.json')).agy.spawnedAt) >= Date.parse(readJson(join(early, 'drain.json')).completedAt), 'the waiter spawned after the first containment');
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'leases')), []);
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'workspaces', workspaceOf(runtime).key, 'leases')), [], 'the write slot and the conversation leases are released');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check One driver per conversation: two follow-ups never run agy on one conversation', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/review-schema-sp07', mode: null, shorter: FAST });
  const followUp = { predecessorId: 'task-mabc0000-000001', conversationId: CONVERSATION, cwd: workspaceOf(runtime).root, agyVersion: '1.5.25' };
  const launches = [0, 1].map(() => launchDirect(t, runtime, taskRequest(runtime, { profile: 'task-read-only', followUp }), { assets: READ_ASSETS, extra: { FAKE_AGY_DELAY_MS: '200' } }));
  const waited = new Set();
  const sampler = sampleAgy(
    launches.map((entry) => entry.jobDir),
    (dir) => {
      if (readJson(join(dir, 'state.json'))?.waitingFor?.lease === 'conversation') waited.add(dir);
    },
  );
  t.after(sampler.stop);
  const results = [];
  for (const { jobDir } of launches) results.push(await terminalResult(jobDir));
  sampler.stop();
  assert.ok(results.every((result) => result.facts?.conversationId === CONVERSATION), 'both runs continued the one conversation');
  assert.equal(sampler.peak, 1, 'one agy process per conversation at a time');
  assert.equal(waited.size, 1, 'the second follow-up waited for the conversation lease');
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'leases')), []);
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'workspaces', workspaceOf(runtime).key, 'leases')), [], 'the conversation lease is released');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT6 check Transfer lease: the seed worker holds it from before its run slot to containment', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/seed-sp11s', mode: null, shorter: FAST });
  const config = fakeConfigDir(runtime.base);
  const transcript = writeTranscript(config.projectsDir, runtime.repo, `${SESSION}.jsonl`, [userLine(1, 'Build the parser.'), assistantLine(2, 'Built.'), commandLine(3, '/agy:transfer')]);
  const env = runtime.env;
  const stateRoot = config.stateRoot;
  const preview = runCompanion(runtime, ['transfer', '--state-root', stateRoot, '--session', SESSION, '--args', `--source ${transcript}`], { env });
  assert.equal(preview.status, 0, preview.stderr);
  const transferId = preview.stdout.match(/^Transfer: ([0-9a-f]{32})/m)[1];
  openRoot(stateRoot, { create: false });
  const held = await holdRunSlots(t, { stateRoot });
  const confirmed = runCompanion(runtime, ['transfer', '--state-root', stateRoot, '--session', SESSION, '--args', `--confirm ${transferId}`], { env: { ...env, FAKE_AGY_DELAY_MS: '200' } });
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const [dir] = jobDirs(stateRoot);
  const transferLease = () => namesIn(join(stateRoot, 'workspaces', workspaceOf(runtime).key, 'leases')).some((name) => name.startsWith('transfer-'));
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.waitingFor?.lease === 'run-slot', 15_000), 'the seed waits for a run slot');
  assert.ok(transferLease(), 'the transfer lease exists before the run slot');
  held();
  const during = { both: false };
  const sampler = setInterval(() => {
    const pid = readJson(join(dir, 'state.json'))?.agy?.pid;
    if (Number.isInteger(pid) && pid > 0 && alive(pid) && transferLease()) during.both = true;
  }, 20);
  t.after(() => clearInterval(sampler));
  await terminalResult(dir);
  clearInterval(sampler);
  assert.ok(during.both, 'the transfer lease stays while agy runs');
  assert.ok(existsSync(join(dir, 'drain.json')), 'containment ended');
  assert.equal(transferLease(), false, 'the worker released the transfer lease after containment');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT5 check Billing (run budget part): with a run budget of 1, two fake jobs never run together', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/review-schema-sp07', mode: null, shorter: FAST });
  openRoot(runtime.stateRoot, { create: true });
  writeDefault(runtime.stateRoot, 'max-parallel', 1);
  const jobs = [0, 1].map(() => launchReview(runtime, { env: { ...runtime.env, FAKE_AGY_DELAY_MS: '150' } }));
  const slots = new Set();
  const sampler = sampleAgy(
    jobs.map((job) => job.dir),
    () => namesIn(join(runtime.stateRoot, 'leases')).filter((name) => /^run-\d+\.json$/.test(name)).forEach((name) => slots.add(name)),
  );
  t.after(sampler.stop);
  for (const { dir } of jobs) assert.equal((await terminalResult(dir)).outcome.state, 'completed');
  sampler.stop();
  assert.equal(sampler.peak, 1, 'one agy process at a time');
  assert.deepEqual([...slots], ['run-1.json'], 'only the one run slot of the budget was used');
  assert.ok(readdirSync(join(runtime.stateRoot, 'workspaces')).length > 0);
  assert.deepEqual(await settleLeaks(runtime), []);
});
