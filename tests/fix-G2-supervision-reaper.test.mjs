// SPDX-License-Identifier: Apache-2.0
/** @file Checks the reaper against the supervision review findings: failed signals, requests during a pass, its lease, wedged workers whose kill ends agy, sent text and failed identity reads. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { reapWorkspace, startReaper } from '../plugins/agy/scripts/lib/reaper.mjs';
import { readLease, takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { addLive, hasLive } from '../plugins/agy/scripts/lib/state-live.mjs';
import { createExclusive, ensureWorkspace, openRoot, writeAtomic } from '../plugins/agy/scripts/lib/state.mjs';
import { POSIX, SESSION, bRuntime, namesIn, settleLeaks } from './B-hermetic.test.mjs';
import { REPO_ROOT, startNode } from './helpers.mjs';
import { COMPANION, alive, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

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
  cancelAckMs: 1000,
  heartbeatStaleMs: 1000,
  wedgeRereadMs: 800,
  'reaper.requestPollMs': 300,
  'reaper.leaseStaleMs': 2000,
});
const KEY = 'repo-0000000000000000';
const PROFILES = Object.freeze({ review: 'review-read-only', task: 'task-write', gate: 'review-read-only', seed: 'transfer-seed' });
const PRELOAD = pathToFileURL(join(REPO_ROOT, 'tests', 'fix-G2-supervision-identity-preload.mjs')).href;
const REAPER = Object.freeze({ kind: 'reaper', workspaceKey: KEY, key: null });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Creates the folder of a job under a state root that the plugin opened, so the root keeps its mode 0700.
 *
 * @param {object} runtime - The test runtime.
 * @param {string} jobId - The job id.
 * @returns {string} The job folder.
 */
const jobDirOf = (runtime, jobId) => {
  openRoot(runtime.stateRoot, { create: true });
  ensureWorkspace(runtime.stateRoot, { key: KEY, root: runtime.repo });
  const dir = join(runtime.stateRoot, 'workspaces', KEY, 'jobs', jobId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
const earlier = (ms) => new Date(Date.now() - ms).toISOString();

const readIdentity = async (pid) => {
  for (let tries = 0; tries < 40; tries += 1) {
    const found = await identity(pid);
    if (found) return found;
    await delay(25);
  }
  throw new Error(`no identity for ${pid}`);
};
const plain = ({ pid, startedAt, command }) => ({ pid, startedAt, command });

const startDetached = (runtime, args) => {
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
  child.unref();
  runtime.extraPids.push(child.pid);
  return child;
};

const deadIdentity = async (runtime) => {
  const child = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', runtime.base]);
  const found = plain(await readIdentity(child.pid));
  process.kill(child.pid, 'SIGKILL');
  await waitFor(() => !alive(child.pid), 3000);
  return found;
};

const fakeWorker = (runtime, jobId) => startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', COMPANION, 'worker', '--state-root', runtime.stateRoot, '--job', jobId]);

/**
 * Starts a stand-in for agy that names the log file of its job, so the provenance check of the reaper matches it.
 *
 * @param {object} runtime - The test runtime.
 * @param {string} dir - The job folder.
 * @param {{stubborn?: boolean}} [options] - With `stubborn`, the stand-in ignores SIGINT and SIGTERM and records the SIGINT in `sigint.marker` of the job folder.
 * @returns {import('node:child_process').ChildProcess} The stand-in, the leader of its own process group.
 */
const standInAgy = (runtime, dir, { stubborn = false } = {}) => {
  const marker = JSON.stringify(join(dir, 'sigint.marker'));
  const code = stubborn
    ? `process.on('SIGINT', () => require('node:fs').writeFileSync(${marker}, 'SIGINT')); process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30);`
    : 'setInterval(() => {}, 1 << 30);';
  return startDetached(runtime, ['-e', code, '--', '--log-file', join(dir, 'agy.log')]);
};

const agyRecord = async (child, dir) => {
  const found = await readIdentity(child.pid);
  return { ...plain(found), pgid: found.pgid, logPath: join(dir, 'agy.log') };
};

/**
 * Writes a job folder by hand, as a worker leaves it, with its live entry.
 *
 * @param {object} runtime - The test runtime.
 * @param {string} jobId - The job id.
 * @param {'review' | 'task' | 'gate' | 'seed'} kind - The job kind.
 * @param {object} records - The records to write by file name.
 * @returns {string} The job folder.
 */
const handJob = (runtime, jobId, kind, records) => {
  const dir = jobDirOf(runtime, jobId);
  const createdAt = earlier(60_000);
  writeAtomic(join(dir, 'request.json'), { schemaVersion: 1, jobId, kind, profile: PROFILES[kind], sessionId: SESSION, workspaceKey: KEY, workspaceRoot: runtime.repo, createdAt });
  for (const [name, value] of Object.entries(records)) {
    if (name === 'descendants.ndjson') writeFileSync(join(dir, name), value.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    else if (typeof value === 'string') writeFileSync(join(dir, name), value);
    else writeAtomic(join(dir, name), value);
  }
  addLive(runtime.stateRoot, { jobId, workspaceKey: KEY, kind, createdAt });
  return dir;
};

const runningState = (jobId, kind, worker, agy = undefined) => ({
  schemaVersion: 1,
  jobId,
  kind,
  sessionId: SESSION,
  workspaceKey: KEY,
  state: 'running',
  phase: 'running',
  createdAt: earlier(60_000),
  worker: { ...plain(worker), pgid: worker.pgid ?? worker.pid },
  ...(agy ? { agy } : {}),
});

const launchOf = (worker) => ({ schemaVersion: 1, workerPid: worker.pid, spawnedAt: earlier(10_000), ackDeadline: earlier(5000) });

const reapOnce = (runtime, jobId, env = runtime.env) =>
  runCompanion(runtime, ['reap', '--state-root', runtime.stateRoot, '--workspace', KEY, ...(jobId ? ['--job', jobId] : [])], { env, timeout: 90_000 });

const startHolder = (runtime, jobId) => startNode(COMPANION, ['reap', '--state-root', runtime.stateRoot, '--workspace', KEY, '--job', jobId], { env: runtime.env, stdio: 'ignore' });

const exited = (child) => new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once('exit', resolve)));

/**
 * Runs a test body with shorter bounds in this process, for a reaper that runs here, and restores the setting afterwards.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {Record<string, number>} shorter - The shorter bounds.
 */
const shorterHere = (t, shorter) => {
  const before = process.env.AGYCC_SHORT_BOUNDS;
  process.env.AGYCC_SHORT_BOUNDS = JSON.stringify(shorter);
  t.after(() => {
    if (before === undefined) delete process.env.AGYCC_SHORT_BOUNDS;
    else process.env.AGYCC_SHORT_BOUNDS = before;
  });
};

test('L3-process-supervision#3: a live agy that the reaper failed to stop three times keeps the live entry and the conversation lease', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  shorterHere(t, FAST);
  const jobId = 'task-survivor-000003';
  const dir = jobDirOf(runtime, jobId);
  // WHY: the stand-in shares the process group of this test process, which runs the reaper, so every group signal is refused as the reaper's own group: a failed signal.
  const agy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)', '--', '--log-file', join(dir, 'agy.log')], { stdio: 'ignore' });
  runtime.extraPids.push(agy.pid);
  t.after(() => agy.kill('SIGKILL'));
  const worker = await deadIdentity(runtime);
  handJob(runtime, jobId, 'task', { 'state.json': runningState(jobId, 'task', worker, await agyRecord(agy, dir)), 'launch.json': launchOf(worker) });
  const conversation = { kind: 'conversation', workspaceKey: KEY, key: 'c-0003' };
  assert.ok(takeLease(runtime.stateRoot, conversation, { jobId, reaperId: null, sessionId: null, workspaceKey: KEY, holder: worker }).taken);
  for (let pass = 0; pass < 3; pass += 1) assert.equal(await reapWorkspace(runtime.stateRoot, KEY, jobId), 0);
  const drain = readJson(join(dir, 'reap-drain.json'));
  assert.ok(drain?.survivors.some((entry) => entry.origin === 'agy'), 'the third failed attempt wrote reap-drain.json with the agy survivor');
  assert.equal(alive(agy.pid), true, 'every signal was refused');
  assert.equal(hasLive(runtime.stateRoot, jobId), true, 'the live entry stays, so a later reaper repeats the stop');
  assert.ok(readLease(runtime.stateRoot, conversation), 'the conversation lease stays while the recorded agy lives');
  agy.kill('SIGKILL');
  assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
});

test('L3-process-supervision#4: a request for a job that the pass already served runs that job again', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: { ...FAST, heartbeatStaleMs: 20_000, interruptGraceMs: 6000, terminateGraceMs: 3000 } });
  const busyId = 'review-busy-000004';
  const busyDir = jobDirOf(runtime, busyId);
  const busyAgy = standInAgy(runtime, busyDir, { stubborn: true });
  const busyWorker = await deadIdentity(runtime);
  handJob(runtime, busyId, 'review', { 'state.json': runningState(busyId, 'review', busyWorker, await agyRecord(busyAgy, busyDir)), 'launch.json': launchOf(busyWorker) });
  const servedId = 'review-served-000004';
  const worker = fakeWorker(runtime, servedId);
  const workerIdentity = await readIdentity(worker.pid);
  const servedDir = handJob(runtime, servedId, 'review', { 'state.json': runningState(servedId, 'review', workerIdentity), 'launch.json': launchOf(workerIdentity), heartbeat: '' });
  const holder = startHolder(runtime, busyId);
  assert.ok(await waitFor(() => existsSync(join(busyDir, 'sigint.marker')), 15_000), 'the holder is stopping the busy run; its scan served the healthy job');
  await delay(1000);
  process.kill(worker.pid, 'SIGKILL');
  await waitFor(() => !alive(worker.pid), 3000);
  createExclusive(join(servedDir, 'cancel.json'), { schemaVersion: 1, requestedAt: new Date().toISOString(), requestedBy: SESSION });
  createExclusive(join(servedDir, 'reap.json'), { schemaVersion: 1, state: 'cancelled', failureClass: null, at: new Date().toISOString(), evidence: { writer: 'cancel', workerPid: worker.pid, workerAlive: false } });
  assert.deepEqual(startReaper(runtime.stateRoot, KEY, servedId, 'cancel'), { started: false, requested: true });
  assert.ok(await waitFor(() => readJson(join(servedDir, 'reap-attempt-1.json')), 8000), 'the holder ran the served job again for the new request');
  assert.ok(await waitFor(() => readJson(join(servedDir, 'reap-drain.json')), 8000));
  await exited(holder);
  assert.deepEqual(readJson(join(busyDir, 'reap-drain.json'))?.survivors, []);
  assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
});

test('L3-process-supervision#10: the reaper holds and renews its lease until its stops end, past the pass bound and the stale age', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: { ...FAST, 'reaper.passMs': 1000, interruptGraceMs: 4000, terminateGraceMs: 2000 } });
  const jobId = 'review-long-000010';
  const dir = jobDirOf(runtime, jobId);
  const agy = standInAgy(runtime, dir, { stubborn: true });
  const worker = await deadIdentity(runtime);
  handJob(runtime, jobId, 'review', { 'state.json': runningState(jobId, 'review', worker, await agyRecord(agy, dir)), 'launch.json': launchOf(worker) });
  const startedAt = Date.now();
  const holder = startHolder(runtime, jobId);
  assert.ok(await waitFor(() => existsSync(join(dir, 'sigint.marker')), 15_000), 'the holder started the stop');
  await delay(Math.max(0, startedAt + 2600 - Date.now()));
  assert.equal(alive(agy.pid), true, 'the stop still runs');
  const lease = readLease(runtime.stateRoot, REAPER);
  assert.ok(lease, 'the holder keeps the reaper lease while its stop runs');
  assert.ok(Date.now() - Date.parse(lease.takenAt) <= 2000, 'the holder renews the lease, so no start judges it stale');
  assert.deepEqual(startReaper(runtime.stateRoot, KEY, null, 'reader'), { started: false, requested: true });
  await exited(holder);
  const attempts = namesIn(dir).filter((name) => name.startsWith('reap-attempt-')).map((name) => readJson(join(dir, name)).reaperId);
  assert.equal(new Set(attempts).size, 1, `one reaper stopped the run: ${attempts.join(', ')}`);
  assert.deepEqual(readJson(join(dir, 'reap-drain.json'))?.survivors, []);
  assert.ok(await waitFor(() => !readLease(runtime.stateRoot, REAPER), 15_000), 'the lease is free after the last pass');
  assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
});

test('L3-process-supervision#9: a wedged worker whose kill also ends agy gets the census first, so the tool process of agy ends too', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  const jobId = 'review-tree-000009';
  const dir = jobDirOf(runtime, jobId);
  const pidFile = (name) => join(runtime.base, `${name}.pid`);
  const toolCode = `const { spawn } = require('node:child_process'); const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)', 'G2-tool', ${JSON.stringify(runtime.base)}], { detached: true, stdio: 'ignore' }); tool.unref(); require('node:fs').writeFileSync(${JSON.stringify(pidFile('tool'))}, String(tool.pid)); setInterval(() => {}, 1 << 30);`;
  // WHY: agy runs in the group of the worker, so the group kill of the wedged worker ends agy as the tree kill on Windows does.
  const workerCode = `const { spawn } = require('node:child_process'); const agy = spawn(process.execPath, ['-e', ${JSON.stringify(toolCode)}, '--', '--log-file', ${JSON.stringify(join(dir, 'agy.log'))}], { stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pidFile('agy'))}, String(agy.pid)); setInterval(() => {}, 1 << 30);`;
  const worker = startDetached(runtime, ['-e', workerCode, COMPANION, 'worker', '--state-root', runtime.stateRoot, '--job', jobId]);
  assert.ok(await waitFor(() => existsSync(pidFile('agy')) && existsSync(pidFile('tool')), 10_000));
  const readPid = (name) => Number(readFileSync(pidFile(name), 'utf8').trim());
  const [agyPid, toolPid] = [readPid('agy'), readPid('tool')];
  runtime.extraPids.push(agyPid, toolPid);
  const [workerIdentity, agyIdentity, toolIdentity] = await Promise.all([worker.pid, agyPid, toolPid].map(readIdentity));
  assert.equal(agyIdentity.pgid, workerIdentity.pgid, 'agy runs in the group of the worker');
  handJob(runtime, jobId, 'review', {
    'state.json': runningState(jobId, 'review', workerIdentity, { ...plain(agyIdentity), pgid: agyIdentity.pgid, logPath: join(dir, 'agy.log') }),
    'launch.json': launchOf(workerIdentity),
    'descendants.ndjson': [{ identity: plain(toolIdentity), parentPid: agyPid, pgid: toolIdentity.pgid, origin: 'tool', firstSeenAt: earlier(3000), openStep: { index: 2, toolName: 'run_command' } }],
  });
  const run = reapOnce(runtime, jobId);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual([readJson(join(dir, 'reap.json')).state, readJson(join(dir, 'reap.json')).failureClass], ['failed', 'worker_unresponsive']);
  assert.ok(await waitFor(() => !alive(worker.pid) && !alive(agyPid), 5000), 'the worker kill ended the worker and agy');
  assert.ok(await waitFor(() => !alive(toolPid), 5000), 'the tool process that the census tied to the verified agy before the kill ended too');
  const drain = readJson(join(dir, 'reap-drain.json'));
  assert.deepEqual([drain.survivors, drain.unverified], [[], []]);
  assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
});

test('L5-privacy-egress#5: a gate or seed job whose worker died after drain.json loses its copies of sent text and its raw log at the reap', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  const worker = await deadIdentity(runtime);
  const workerDrain = (jobId) => ({ schemaVersion: 1, jobId, owner: 'worker', end: 'natural', pipesClosed: true, signals: [], survivors: [], unverified: [], finalCensus: { at: earlier(1000), liveMembers: 0 }, failures: [], completedAt: earlier(1000) });
  const gateId = 'gate-sent-000005';
  const gateDir = handJob(runtime, gateId, 'gate', {
    'state.json': runningState(gateId, 'gate', worker),
    'launch.json': launchOf(worker),
    'drain.json': workerDrain(gateId),
    'message.txt': 'the masked last message',
    'prompt.ndjson': '{"type":"user"}\n',
    'agy.log': 'a raw agy log line\n',
  });
  mkdirSync(join(gateDir, 'context'));
  writeFileSync(join(gateDir, 'context', 'diff.patch'), 'patch text\n');
  const seedId = 'seed-sent-000005';
  const seedDir = handJob(runtime, seedId, 'seed', {
    'state.json': runningState(seedId, 'seed', worker),
    'launch.json': launchOf(worker),
    'drain.json': workerDrain(seedId),
    'handoff.txt': 'the masked handoff',
    'prompt.ndjson': '{"type":"user"}\n',
  });
  const run = reapOnce(runtime, null);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(readJson(join(gateDir, 'reap.json')) && readJson(join(seedDir, 'reap.json')), 'both jobs got their terminal record');
  for (const name of ['message.txt', 'prompt.ndjson', 'context', 'agy.log']) assert.equal(existsSync(join(gateDir, name)), false, `gate ${name}`);
  assert.ok(existsSync(join(gateDir, 'reap-agy-log.txt')), 'the raw log left after its masked copy');
  for (const name of ['handoff.txt', 'prompt.ndjson']) assert.equal(existsSync(join(seedDir, name)), false, `seed ${name}`);
  assert.equal(hasLive(runtime.stateRoot, gateId) || hasLive(runtime.stateRoot, seedId), false);
});

test('L3-process-supervision#6: a reaper whose identity reads of a healthy worker fail neither reaps the job nor stops its run', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: { ...FAST, heartbeatStaleMs: 20_000 } });
  const jobId = 'review-healthy-000006';
  const dir = jobDirOf(runtime, jobId);
  const worker = fakeWorker(runtime, jobId);
  const workerIdentity = await readIdentity(worker.pid);
  const agy = standInAgy(runtime, dir);
  handJob(runtime, jobId, 'review', { 'state.json': runningState(jobId, 'review', workerIdentity, await agyRecord(agy, dir)), 'launch.json': launchOf(workerIdentity), heartbeat: '' });
  const failing = (times) => ({ ...runtime.env, NODE_OPTIONS: `--import=${PRELOAD}`, G2_TEST_FAIL_IDENTITY_PIDS: String(worker.pid), ...(times ? { G2_TEST_FAIL_IDENTITY_TIMES: String(times) } : {}) });
  for (const times of [1, null]) {
    const run = reapOnce(runtime, jobId, failing(times));
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readJson(join(dir, 'reap.json')), undefined, `no terminal record after ${times ?? 'every'} failed read`);
    assert.equal(alive(worker.pid) && alive(agy.pid), true, 'the worker and its run live on');
  }
  assert.equal(hasLive(runtime.stateRoot, jobId), true);
  [worker, agy].forEach((child) => child.kill('SIGKILL'));
  assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
});

