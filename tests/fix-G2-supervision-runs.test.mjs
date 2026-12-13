// SPDX-License-Identifier: Apache-2.0
/** @file Checks live runs against the supervision review findings: failed identity reads in the worker and in the gate waiter watch, and a host sleep during a model wait. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { version } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { runGatedStop } from '../plugins/agy/scripts/lib/gate-hook.mjs';
import { markOf, takeMark } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { createMark, writeGate } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { SCHEMA_VERSION, createExclusive, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { POSIX, SESSION, bRuntime, launchReview, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { FAKE_AGY, REPO_ROOT, makeTempDir } from './helpers.mjs';
import { jobDirs, readJson, settleJobs, waitFor } from './runtime-fixture.mjs';

const FAST = Object.freeze({
  heartbeatMs: 200,
  'census.otherMs': 1000,
  'census.commandWorkMs': 400,
  'census.survivorRecheckMs': 300,
  interruptGraceMs: 1000,
  terminateGraceMs: 800,
  descendantGraceMs: 800,
  containmentWaitMs: 1500,
  pipeDrainMs: 1000,
});
const PRELOAD = pathToFileURL(join(REPO_ROOT, 'tests', 'fix-G2-supervision-identity-preload.mjs')).href;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readIdentity = async (pid) => {
  for (let tries = 0; tries < 40; tries += 1) {
    const found = await identity(pid);
    if (found) return found;
    await delay(25);
  }
  throw new Error(`no identity for ${pid}`);
};

const cancel = (dir) => createExclusive(join(dir, 'cancel.json'), { schemaVersion: 1, requestedAt: new Date().toISOString(), requestedBy: SESSION });

test('L3-process-supervision#6: a worker whose first read of its own identity fails records its real identity, never unknown', { skip: !POSIX }, async (t) => {
  const failFirstSelfRead = { NODE_OPTIONS: `--import=${PRELOAD}`, G2_TEST_FAIL_IDENTITY_PIDS: 'self', G2_TEST_FAIL_IDENTITY_TIMES: '1' };
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: FAST, extra: failFirstSelfRead });
  const { dir } = launchReview(runtime);
  assert.ok(await waitFor(() => readJson(join(dir, 'state.json'))?.worker, 15_000), 'the worker recorded itself');
  const workerPid = readJson(join(dir, 'launch.json')).workerPid;
  const actual = await readIdentity(workerPid);
  const { worker } = readJson(join(dir, 'state.json'));
  assert.deepEqual([worker.pid, worker.startedAt, worker.command], [actual.pid, actual.startedAt, actual.command], 'the worker read its identity again after the failed read');
  cancel(dir);
  assert.equal((await terminalResult(dir)).outcome.state, 'cancelled');
  assert.deepEqual(await settleLeaks(runtime), []);
});

const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'AGYCC_DELEGATED', 'SANDBOX_RUNTIME', 'SRT_SSH_PROXY_COMMAND', 'BASH_DEFAULT_TIMEOUT_MS'];
const ENABLED_AT = '2026-12-01T00:00:00.000Z';

const gitIn = (repo, home, ...args) => spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env: { ...process.env, HOME: home }, encoding: 'utf8' });

/**
 * Sets variables of this process for one test and restores them after it.
 *
 * The launcher passes the environment of this process to the worker, so a gated Stop that runs
 * here hands these variables to its gate worker.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {Record<string, string | undefined>} values - The variables; undefined removes one.
 */
const withEnv = (t, values) => {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const apply = (entries) =>
    Object.entries(entries).forEach(([name, value]) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  apply(values);
  t.after(() => apply(before));
};

/**
 * Creates a git repository with an enabled gate and a turn mark of the session, with the fake agy for the gate worker.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {Record<string, string>} extra - Further variables for the gate worker.
 * @returns {Promise<{repo: string, data: string, stateRoot: string, env: Record<string, string | undefined>}>} The gate.
 */
const makeGate = async (t, extra) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const tmp = join(base, 'tmp');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(home);
  mkdirSync(tmp);
  gitIn(repo, home, 'init', '-q');
  writeFileSync(join(repo, 'src', 'calc.js'), 'export const one = 1;\n');
  gitIn(repo, home, 'add', '-A');
  gitIn(repo, home, 'commit', '-qm', 'base');
  const data = join(base, 'data', 'agy-inline');
  const stateRoot = join(data, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const workspace = workspaceKey(repo);
  ensureWorkspace(stateRoot, workspace);
  writeGate(stateRoot, workspace.key, { schemaVersion: SCHEMA_VERSION, enabledAt: ENABLED_AT, disclosureVersion: version('gate') });
  createMark(stateRoot, workspace.key, SESSION, markOf((await takeMark(repo, 30_000)).snapshot, ENABLED_AT, 'setup'));
  withEnv(t, {
    ...Object.fromEntries(HOST_VARIABLES.map((name) => [name, undefined])),
    HOME: home,
    AGYCC_AGY_PATH: FAKE_AGY,
    FAKE_AGY_FIXTURE: '1.5.25/E-gate-allow',
    FAKE_AGY_MODE: '',
    FAKE_AGY_RECORD: join(base, 'record'),
    AGYCC_SHORT_BOUNDS: JSON.stringify({ heartbeatMs: 200 }),
    ...extra,
  });
  return { repo, data, stateRoot, env: { ...process.env, TMPDIR: tmp } };
};

test('L3-process-supervision#6: a failed identity read of a living Stop entry does not end its gate run as abandoned', { skip: !POSIX }, async (t) => {
  const waiter = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore' });
  waiter.unref();
  t.after(() => waiter.kill('SIGKILL'));
  const asWaiter = await readIdentity(waiter.pid);
  const scratch = makeTempDir(t);
  const log = join(scratch, 'failed-reads.log');
  // WHY: the allowing review waits 2.5 s on the model, so supervision ticks run while the waiter reads fail.
  const script = join(scratch, 'slow-allow.json');
  const allow = (from, to) => ({ replay: { fixture: '1.5.25/E-gate-allow', from, to } });
  writeFileSync(script, JSON.stringify({ name: 'slow-allow', stream: [], script: [allow(0, 1), { stdin: true }, allow(1, 2), { sleep: 2500 }, allow(2, 7), { exit: 0 }] }));
  const gate = await makeGate(t, { FAKE_AGY_MODE: 'B-script', FAKE_AGY_SCRIPT: script, NODE_OPTIONS: `--import=${PRELOAD}`, G2_TEST_FAIL_IDENTITY_PIDS: String(waiter.pid), G2_TEST_FAIL_IDENTITY_LOG: log });
  writeFileSync(join(gate.repo, 'src', 'added.js'), 'export const two = 2;\n');
  // WHY: the Stop entry runs in this test process, so the waiter that the gate worker watches is a separate process whose reads fail.
  const output = await runGatedStop({ session_id: SESSION, cwd: gate.repo, stop_hook_active: false, last_assistant_message: 'Done.' }, gate.data, (() => {
    const startedMs = Date.now();
    return () => Date.now() - startedMs;
  })(), {
    env: gate.env,
    cwd: gate.repo,
    firstRunNotice: () => null,
    bounds: { deadlineMs: 60_000, pollMs: 100, windowMs: 30_000 },
    identity: (pid) => (pid === process.pid ? asWaiter : identity(pid)),
  });
  assert.ok(await settleJobs(gate.stateRoot));
  const [dir] = jobDirs(gate.stateRoot);
  const result = readJson(join(dir, 'result.json'));
  const failedReads = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(failedReads.length > 0, 'the gate worker read the waiter and the reads failed');
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.supervision.stop], ['completed', null, null], `${failedReads.length} failed reads did not abandon the gate run`);
  assert.equal(JSON.parse(output.stdout).decision, undefined, 'the gate allowed the stop with its review verdict');
});

test('GAP3#1: a worker and agy paused past the quiet threshold, as by a host sleep, end stalled only after awake quiet time', { skip: !POSIX }, async (t) => {
  const quietMs = 6000;
  const runtime = bRuntime(t, { fixture: '1.5.25/B-e25-quiet', shorter: { ...FAST, quietThresholdMs: quietMs } });
  const { dir } = launchReview(runtime);
  const state = () => readJson(join(dir, 'state.json')) ?? {};
  assert.ok(await waitFor(() => state().lastStep?.stepType === 'agent_response', 20_000), 'the run answered once and waits quietly');
  const groups = [readJson(join(dir, 'launch.json')).workerPid, state().agy.pgid];
  groups.forEach((pgid) => process.kill(-pgid, 'SIGSTOP'));
  t.after(() =>
    groups.forEach((pgid) => {
      try {
        process.kill(-pgid, 'SIGCONT');
      } catch {
        // WHY: the group may already have ended.
      }
    }),
  );
  await delay(2 * quietMs);
  const resumedAt = Date.now();
  groups.forEach((pgid) => process.kill(-pgid, 'SIGCONT'));
  const result = await terminalResult(dir, 40_000);
  assert.deepEqual([result.supervision.stop.trigger, result.supervision.stop.source], ['stalled', 'quiet'], 'the quiet run still ends stalled');
  const afterWakeMs = Date.parse(result.supervision.stop.at) - resumedAt;
  assert.ok(afterWakeMs >= 3000, `the stall stop waited for awake quiet time after the wake: ${afterWakeMs} ms`);
  assert.ok(result.supervision.suspendedMs >= quietMs, `the supervision facts record the pause: ${result.supervision.suspendedMs} ms`);
  assert.deepEqual(await settleLeaks(runtime), []);
});
