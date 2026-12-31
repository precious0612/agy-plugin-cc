// SPDX-License-Identifier: Apache-2.0
/** @file Checks how the reaper supervises workers and their runs as processes and job records change. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CANDIDATE_PORTS, rescueViews } from '../plugins/agy/scripts/lib/handlers/task-resume-candidate.mjs';
import { jobView } from '../plugins/agy/scripts/lib/job-control.mjs';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { needsReaper, reapWorkspace, startReaper } from '../plugins/agy/scripts/lib/reaper.mjs';
import { readLease, takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { addLive, addReapRequest, hasLive } from '../plugins/agy/scripts/lib/state-live.mjs';
import { createExclusive, ensureWorkspace, openRoot, readJobFiles, writeAtomic } from '../plugins/agy/scripts/lib/state.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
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
  try {
    return plain(await readIdentity(child.pid));
  } finally {
    child.kill('SIGKILL');
    assert.ok(await waitFor(() => !alive(child.pid), 3000));
  }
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

const exited = async (child) => {
  assert.ok(await waitFor(() => child.exitCode !== null || child.signalCode !== null, 90_000), `pid ${child.pid} exited`);
};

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
  assert.ok(await waitFor(() => !alive(worker.pid), 3000));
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

const RACE_PRELOAD = pathToFileURL(join(REPO_ROOT, 'tests', 'B-reaper-race-preload.mjs')).href;
const SLOT = Object.freeze({ kind: 'run-slot', workspaceKey: KEY, key: 1 });
const CONVERSATION = Object.freeze({ kind: 'conversation', workspaceKey: KEY, key: 'c-0001' });
const RACE_LIMITS = Object.freeze({ ...FAST, heartbeatStaleMs: undefined, wedgeRereadMs: 2000, cancelAckMs: 4000 });
const oldCancel = () => ({ schemaVersion: 1, requestedAt: earlier(30_000), requestedBy: SESSION });
const moveAt = (events, files) => ({ events: [events].flat(), files });
const repairAt = (event, files) => moveAt([event, 'record'], files);

const raceEnv = ({ runtime, dir, worker, mode, log }, actions, waitMs) => {
  const staged = actions.map(({ events, files }, index) => ({
    events,
    files: Object.fromEntries(Object.entries(files).map(([name, value]) => {
      const source = join(runtime.base, `move-${index}-${name}`);
      writeFileSync(source, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
      return [name, source];
    })),
  }));
  const config = { dir, pid: worker?.pid ?? null, mode, log, actions: staged, waitMs };
  return { ...runtime.env, NODE_OPTIONS: `--import=${RACE_PRELOAD}`, B_REAPER_RACE: JSON.stringify(config) };
};

/**
 * Runs a reaper pass in the fixture workspace.
 *
 * WHY: a named start supplies both a command argument and a filed request alongside the scan.
 *
 * @param {object} runtime - The test runtime.
 * @param {object} env - The companion environment.
 * @param {boolean} unconfirmed - Whether to keep a killed Linux worker uncollected.
 * @param {string} [jobId] - The job of a named start.
 * @returns {Promise<object>} The exit status and standard error.
 * @throws {Error} When the request cannot be filed or the child fails to exit.
 */
const runPass = async (runtime, env, unconfirmed, jobId) => {
  const args = ['reap', '--state-root', runtime.stateRoot, '--workspace', KEY];
  if (jobId) {
    addReapRequest(runtime.stateRoot, { jobId, workspaceKey: KEY, requester: 'reader' });
    args.push('--job', jobId);
  }
  const options = { env, timeout: 60_000, killSignal: 'SIGKILL' };
  // WHY: on Linux the parent must defer collecting the killed worker so /proc/<pid> still has its real owner during the failed identity reads.
  if (unconfirmed && process.platform === 'linux') return runCompanion(runtime, args, options);
  const child = startNode(COMPANION, args, { ...options, cwd: runtime.repo, stdio: ['ignore', 'ignore', 'pipe'] });
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const closed = once(child, 'close');
  await exited(child);
  const [status] = await closed;
  return { status, stderr: Buffer.concat(stderr).toString() };
};

const ended = async (...members) => {
  for (const { pid } of members) assert.ok(await waitFor(() => !alive(pid), 5000), `pid ${pid} ended`);
};

/**
 * Ends any stand-ins left alive by a race and checks each exit.
 *
 * WHY: even a failed assertion must release the fixture processes before the census.
 *
 * @param {...import('node:child_process').ChildProcess} children - Stand-ins started for the case.
 * @returns {Promise<void>}
 * @throws {Error} When a stand-in fails to exit.
 */
const stopStandIns = async (...children) => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await ended(...children);
};

/**
 * Registers a job race with stand-ins and a pass observed by the preload.
 *
 * WHY: each case needs its own job folder and a final check that every stand-in ended.
 *
 * @param {string} name - The test name.
 * @param {object} options - Worker, run, job kind, signal mode and optional shorter bounds.
 * @param {Function} body - Assertions over the fixture and pass.
 * @returns {void}
 */
const raceTest = (name, { worker: condition = 'dead', agy: withAgy = true, kind = 'review', mode = 'normal', limits = RACE_LIMITS }, body) => {
  test(name, { skip: !POSIX }, async (t) => {
    const shorter = mode === 'late' ? { ...limits, descendantGraceMs: undefined } : limits;
    const runtime = bRuntime(t, { shorter });
    const jobId = `${kind}-race-000001`;
    const dir = jobDirOf(runtime, jobId);
    const log = join(runtime.base, 'events');
    const workerChild = ['healthy', 'hung'].includes(condition) ? fakeWorker(runtime, jobId) : null;
    const agyChild = withAgy ? standInAgy(runtime, dir) : null;
    try {
      const worker = workerChild ? await readIdentity(workerChild.pid) : condition === 'dead' ? await deadIdentity(runtime) : null;
      const agy = agyChild ? await agyRecord(agyChild, dir) : null;
      const state = worker && runningState(jobId, kind, worker, agy);
      const launch = worker && launchOf(worker);
      const claim = worker && { schemaVersion: 1, pid: worker.pid, at: earlier(5000) };
      const ledger = agy && [{ identity: plain(agy), parentPid: worker.pid, pgid: agy.pgid, origin: 'agy', firstSeenAt: earlier(3000), openStep: null }];
      const result = { schemaVersion: 1, jobId, kind, outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, facts: null, rendered: '', completedAt: earlier(1000) };
      const queued = { schemaVersion: 1, jobId, kind, sessionId: SESSION, workspaceKey: KEY, state: 'queued', createdAt: earlier(60_000) };
      const setup = (records) => handJob(runtime, jobId, kind, { ...(condition === 'healthy' ? { heartbeat: '' } : {}), ...records });
      const start = async (actions = [], named = false) => {
        const wait = existsSync(join(dir, 'cancel.json')) ? shorter.cancelAckMs : shorter.wedgeRereadMs;
        // WHY: allow for timer rounding while keeping the threshold far above the reader's 50 ms retry.
        const env = raceEnv({ runtime, dir, worker, mode, log }, actions, wait - 5);
        return runPass(runtime, env, mode === 'unconfirmed', named ? jobId : undefined);
      };
      const again = () => runPass(runtime, runtime.env, false);
      const files = () => readJobFiles(dir, jobId);
      const live = () => hasLive(runtime.stateRoot, jobId);
      const hold = (resource) => assert.ok(takeLease(runtime.stateRoot, resource, { jobId, reaperId: null, sessionId: null, workspaceKey: KEY, holder: worker }).taken);
      const lease = (resource) => readLease(runtime.stateRoot, resource);
      const finish = (run, order = []) => {
        const events = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
        assert.deepEqual(events.filter((event) => order.includes(event)), order);
        assert.equal(run.status, 0, run.stderr);
        assert.equal(run.stderr, '');
      };
      await body({ runtime, dir, jobId, worker, agy, state, launch, queued, claim, ledger, result, setup, start, again, files, live, hold, lease, finish });
    } finally {
      await stopStandIns(...[workerChild, agyChild].filter(Boolean));
      assert.deepEqual(await settleLeaks(runtime, 5000, runtime.extraPids), []);
    }
  });
};

const completed = (files) => {
  assert.equal(files.reap, undefined);
  const view = jobView(files);
  assert.deepEqual([view.state, view.source], ['completed', 'result']);
  return view;
};

const reaped = (files, state, failureClass) => {
  assert.deepEqual([files.reap?.state, files.reap?.failureClass], [state, failureClass]);
  const view = jobView(files);
  assert.deepEqual([view.state, view.failureClass, view.source], [state, failureClass, 'reap']);
};

const stillOpen = (files) => {
  assert.equal(files.reap, undefined);
  assert.equal(jobView(files).terminal, false);
};

for (const [name, mode, arrival] of [
  ['T1: the result at late delivery survives the worker kill', 'late', 'delivered'],
  ['T1d-c: the result at a refused kill carries no worker kill notice', 'refused', 'kill'],
  ['T1e: the result of a worker already gone at the kill survives without a worker attempt', 'ended', 'kill'],
]) {
  raceTest(name, { worker: 'hung', mode }, async ({ dir, worker, agy, state, launch, result, setup, start, files, live, finish }) => {
    setup({ 'state.json': state, 'launch.json': launch });
    const run = await start([moveAt(arrival, { 'result.json': result })]);
    const records = files();
    const view = completed(records);
    const attempts = records.reapAttempts.filter((attempt) => attempt.target === 'worker');
    if (mode === 'late') assert.deepEqual(attempts.map((attempt) => attempt.failureClass), ['worker_unresponsive']);
    if (mode === 'ended') assert.deepEqual(attempts, []);
    if (mode === 'refused') {
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].failureClass ?? null, null);
      assert.doesNotMatch(view.notices.join('\n'), /worker_unresponsive|reaper ended/);
      assert.ok(alive(worker.pid));
      assert.ok(alive(agy.pid));
      assert.equal(existsSync(join(dir, 'reap-drain.json')), false);
    } else {
      await ended(worker, agy);
    }
    assert.equal(live(), mode === 'refused');
    finish(run, mode === 'refused' ? ['kill'] : ['kill', 'delivered']);
  });
}

raceTest('T1f: a delivered kill without a confirmed worker exit keeps the live entry for another pass', { worker: 'hung', mode: 'unconfirmed' }, async ({ worker, agy, state, launch, setup, start, again, files, live, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch });
  const run = await start();
  reaped(files(), 'failed', 'worker_unresponsive');
  await ended(worker, agy);
  assert.equal(live(), true);
  finish(run, ['kill', 'delivered']);
  const next = await again();
  reaped(files(), 'failed', 'worker_unresponsive');
  assert.equal(live(), false);
  finish(next);
});

raceTest('T1c: a heartbeat failure is recorded only after the late kill is delivered', { worker: 'hung', mode: 'late' }, async ({ worker, agy, state, launch, setup, start, files, live, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch });
  const run = await start();
  const records = files();
  reaped(records, 'failed', 'worker_unresponsive');
  assert.equal(records.reap?.evidence?.wedged, 'heartbeat');
  await ended(worker, agy);
  assert.equal(live(), false);
  finish(run, ['kill', 'delivered', 'record']);
});

raceTest('T1d-b: cancellation is recorded after a refused kill and a later pass ends the run', { worker: 'hung', mode: 'refused' }, async ({ dir, worker, agy, state, launch, setup, start, again, files, live, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch, 'cancel.json': oldCancel() });
  const run = await start();
  reaped(files(), 'cancelled', null);
  assert.ok(alive(worker.pid));
  assert.ok(alive(agy.pid));
  assert.equal(existsSync(join(dir, 'reap-drain.json')), false);
  assert.equal(live(), true);
  finish(run, ['kill', 'record']);
  const next = await again();
  reaped(files(), 'cancelled', null);
  await ended(worker, agy);
  assert.equal(live(), false);
  finish(next);
});

raceTest('T1g: a result arriving on the second read stands when the worker was gone at the first check', { agy: false }, async ({ state, launch, result, setup, start, files, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch });
  const run = await start([moveAt('second read', { 'result.json': result })]);
  completed(files());
  finish(run, ['second read']);
});

for (const [name, otherReader] of [
  ['T2: a healthy worker appearing at the second read keeps its job', false],
  ['T2c: a healthy worker appearing with another reader’s record keeps its live entry and the exact record', true],
]) {
  raceTest(name, { worker: 'healthy', agy: false }, async ({ dir, worker, launch, queued, setup, start, files, live, finish }) => {
    setup({ 'state.json': queued });
    const bytes = JSON.stringify({ schemaVersion: 1, state: 'failed', failureClass: 'launch_failed', at: earlier(1000), evidence: { writer: 'reader', workerPid: null, workerAlive: false } }, null, 2);
    const run = await start([moveAt('second read', { 'launch.json': launch, ...(otherReader ? { 'reap.json': bytes } : {}) })]);
    const records = files();
    if (otherReader) {
      reaped(records, 'failed', 'launch_failed');
      assert.equal(readFileSync(join(dir, 'reap.json'), 'utf8'), bytes);
    } else {
      stillOpen(records);
    }
    assert.equal(records.launch?.workerPid, worker.pid);
    assert.ok(alive(worker.pid));
    assert.equal(live(), true);
    finish(run, ['second read']);
  });
}

raceTest('T2b: a dead worker appearing at the second read is probed before worker_lost', { agy: false }, async ({ worker, launch, queued, setup, start, files, live, finish }) => {
  setup({ 'state.json': queued });
  const run = await start([moveAt('second read', { 'launch.json': launch })]);
  const records = files();
  reaped(records, 'failed', 'worker_lost');
  assert.equal(records.reap?.evidence?.workerPid, worker.pid);
  assert.equal(live(), false);
  finish(run, ['second read', 'probe', 'record']);
});

for (const [name, condition, event] of [
  ['T3a: a repaired result survives the second look after a dead worker', 'dead', 'second look result.json'],
  ['T3g: a repaired result survives the second look after killing a wedged worker', 'hung', 'second look result.json after kill'],
]) {
  raceTest(name, { worker: condition }, async ({ worker, agy, state, launch, result, setup, start, files, live, finish }) => {
    setup({ 'state.json': state, 'launch.json': launch, 'result.json': '{' });
    const run = await start([repairAt(event, { 'result.json': result })]);
    completed(files());
    await ended(worker, agy);
    assert.equal(live(), false);
    finish(run, condition === 'hung' ? ['kill', 'delivered', event] : [event]);
  });
}

raceTest('T3i: a result seen before damage at the second read still prevents a reap record', { agy: false }, async ({ dir, state, launch, result, setup, start, files, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch, 'result.json': result });
  const run = await start([moveAt('second read', { 'result.json': '{' })]);
  const records = files();
  writeAtomic(join(dir, 'result.json'), result);
  assert.equal(records.reap, undefined);
  assert.ok(records.unreadable.includes('result.json'));
  completed(files());
  finish(run, ['second read']);
});

for (const bytes of ['{', '{}']) {
  raceTest(`T3b: a permanently unreadable result (${bytes}) stays intact and is classified as result_unreadable`, {}, async ({ runtime, dir, jobId, agy, state, launch, setup, start, files, live, finish }) => {
    setup({ 'state.json': state, 'launch.json': launch, 'result.json': bytes });
    if (bytes === '{}') {
      const entry = { jobId, workspaceKey: KEY };
      assert.doesNotThrow(() => assert.equal(needsReaper(runtime.stateRoot, entry, bounds('review', PROFILES.review), Date.now()), true), 'needsReaper accepts a result without an outcome');
      assert.doesNotThrow(() => rescueViews(runtime.stateRoot, KEY, CANDIDATE_PORTS));
    }
    const run = await start();
    const records = files();
    reaped(records, 'failed', 'result_unreadable');
    assert.deepEqual(records.reap.evidence.unreadable, ['result.json']);
    assert.equal(readFileSync(join(dir, 'result.json'), 'utf8'), bytes);
    await ended(agy);
    assert.equal(live(), false);
    finish(run, ['second look result.json', 'record']);
  });
}

for (const withLedger of [true, false]) {
  raceTest(`T3c: damaged state with a worker claim ${withLedger ? 'uses the ledger to stop agy' : 'keeps both leases until the run can be identified'}`, { kind: 'task' }, async ({ dir, jobId, agy, state, launch, claim, ledger, setup, start, again, files, live, hold, lease, finish }) => {
    setup({ 'launch.json': launch, 'state.json': '{', 'worker-claim.json': claim, ...(withLedger ? { 'descendants.ndjson': ledger } : {}) });
    if (!withLedger) {
      hold(SLOT);
      hold(CONVERSATION);
    }
    const run = await start();
    const records = files();
    assert.ok(records.reap);
    assert.equal(jobView(records).source, 'reap');
    if (withLedger) {
      await ended(agy);
      assert.equal(live(), false);
      finish(run);
      return;
    }
    assert.ok(alive(agy.pid));
    assert.equal(live(), true);
    assert.equal(lease(SLOT)?.jobId, jobId);
    assert.equal(lease(CONVERSATION)?.jobId, jobId);
    assert.equal(existsSync(join(dir, 'reap-drain.json')), false);
    finish(run);
    writeAtomic(join(dir, 'state.json'), state);
    const next = await again();
    assert.equal(jobView(files()).source, 'reap');
    await ended(agy);
    assert.equal(live(), false);
    assert.equal(lease(SLOT), null);
    assert.equal(lease(CONVERSATION), null);
    finish(next);
  });
}

raceTest('T3d: a gate request over 256 KiB still identifies the sent copies to remove', { kind: 'gate', agy: false }, async ({ dir, state, launch, setup, start, files, live, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch, 'message.txt': 'masked message', 'prompt.ndjson': '{"type":"user"}\n' });
  const request = join(dir, 'request.json');
  writeAtomic(request, { ...readJson(request), rawArguments: 'x'.repeat(256 * 1024) });
  mkdirSync(join(dir, 'context'));
  writeFileSync(join(dir, 'context', 'diff.patch'), 'patch\n');
  const run = await start();
  reaped(files(), 'failed', 'worker_lost');
  for (const name of ['message.txt', 'prompt.ndjson', 'context']) assert.equal(existsSync(join(dir, name)), false, name);
  assert.equal(live(), false);
  finish(run);
});

raceTest('T3e: a damaged launch without a claim gets a second look before launch_failed', { worker: 'none', agy: false }, async ({ queued, setup, start, files, live, finish }) => {
  setup({ 'state.json': queued, 'launch.json': '{' });
  const run = await start();
  reaped(files(), 'failed', 'launch_failed');
  assert.equal(live(), false);
  finish(run, ['second look launch.json', 'record']);
});

for (const [name, hasClaim] of [
  ['T3h: a second look restores the state and launch of a healthy worker', false],
  ['T3j: the claim identifies a healthy worker despite permanent damage to state and launch', true],
]) {
  raceTest(name, { worker: 'healthy' }, async ({ worker, agy, state, launch, claim, setup, start, files, live, finish }) => {
    setup({ 'state.json': '{', 'launch.json': '{', ...(hasClaim ? { 'worker-claim.json': claim } : {}) });
    const event = 'second look state.json';
    const run = await start(hasClaim ? [] : [repairAt(event, { 'state.json': state, 'launch.json': launch })]);
    stillOpen(files());
    assert.ok(alive(worker.pid));
    assert.ok(alive(agy.pid));
    assert.equal(live(), true);
    finish(run, hasClaim ? [] : [event]);
  });
}

raceTest('T3k-a: an acknowledgment recovered at the second look protects a healthy worker and agy', { worker: 'healthy' }, async ({ worker, agy, state, launch, setup, start, files, finish }) => {
  setup({ 'state.json': '{', 'launch.json': launch, 'cancel.json': oldCancel() });
  const event = 'second look state.json';
  const acknowledged = { ...state, cancelAcknowledgedAt: earlier(1000) };
  const run = await start([repairAt(event, { 'state.json': acknowledged })]);
  stillOpen(files());
  assert.ok(alive(worker.pid));
  assert.ok(alive(agy.pid));
  finish(run, [event]);
});

raceTest('T3k-b: a hung worker with permanently unreadable state is stopped on an old cancel', { worker: 'hung' }, async ({ worker, agy, launch, ledger, setup, start, files, live, finish }) => {
  setup({ 'state.json': '{', 'launch.json': launch, 'cancel.json': oldCancel(), 'descendants.ndjson': ledger });
  const run = await start();
  reaped(files(), 'cancelled', null);
  await ended(worker, agy);
  assert.equal(live(), false);
  finish(run);
});

for (const expired of [false, true]) {
  raceTest(`T3l: damaged state releases the run slot ${expired ? 'past the class cap with a claim' : 'without a claim'}`, { agy: false }, async ({ dir, launch, claim, setup, start, files, live, hold, lease, finish }) => {
    setup({ 'state.json': '{', 'launch.json': launch, ...(expired ? { 'worker-claim.json': claim, heartbeat: '' } : {}) });
    if (expired) {
      const old = new Date(earlier(bounds('review', PROFILES.review).classCapMs + 60_000));
      utimesSync(join(dir, 'heartbeat'), old, old);
    }
    hold(SLOT);
    const run = await start();
    assert.equal(jobView(files()).terminal, true);
    assert.equal(live(), false);
    assert.equal(lease(SLOT), null);
    finish(run);
  });
}

raceTest('T2d: a newly queued gate keeps its message and live entry before launch', { worker: 'none', agy: false, kind: 'gate' }, async ({ runtime, dir, jobId, queued, start, files, live, finish }) => {
  const createdAt = new Date().toISOString();
  writeAtomic(join(dir, 'request.json'), { schemaVersion: 1, jobId, kind: 'gate', profile: PROFILES.gate, sessionId: SESSION, workspaceKey: KEY, workspaceRoot: runtime.repo, createdAt });
  writeAtomic(join(dir, 'state.json'), { ...queued, createdAt });
  writeFileSync(join(dir, 'message.txt'), 'masked message');
  addLive(runtime.stateRoot, { jobId, workspaceKey: KEY, kind: 'gate', createdAt });
  const run = await start();
  stillOpen(files());
  assert.equal(existsSync(join(dir, 'reap.json')), false);
  assert.equal(existsSync(join(dir, 'reap-drain.json')), false);
  assert.equal(readFileSync(join(dir, 'message.txt'), 'utf8'), 'masked message');
  assert.equal(live(), true);
  finish(run, ['second read']);
});

const SHORT_LOOK = Object.freeze({ ...RACE_LIMITS, wedgeRereadMs: 400 });

raceTest('T3m-a: the first state identifies agy after the second read loses state without a ledger', { limits: SHORT_LOOK }, async ({ agy, state, launch, claim, setup, start, files, live, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch, 'worker-claim.json': claim });
  const run = await start([moveAt('second read', { 'state.json': '{' })]);
  assert.ok(files().unreadable.includes('state.json'));
  await ended(agy);
  assert.equal(live(), false);
  finish(run, ['second read', 'record']);
});

raceTest('T3m-b: a queued job keeps the dead worker pid from the first launch read', { agy: false }, async ({ worker, queued, launch, setup, start, files, finish }) => {
  setup({ 'state.json': queued, 'launch.json': launch });
  const run = await start([moveAt('second read', { 'launch.json': '{' })]);
  const records = files();
  assert.ok(records.unreadable.includes('launch.json'));
  reaped(records, 'failed', 'worker_lost');
  assert.equal(records.reap.evidence.workerPid, worker.pid);
  finish(run, ['second read', 'record']);
});

for (const [arm, description] of [
  ['a', 'a living agy pid without a start time or command'],
  ['b', 'a ledger that is a folder'],
  ['c', 'a drain naming an agy survivor with damaged state'],
  ['d', 'a claim without state'],
]) {
  raceTest(`T3n-${arm}: ${description} keeps the run slot and live entry`, { limits: SHORT_LOOK }, async ({ dir, jobId, agy, state, launch, claim, ledger, setup, start, files, hold, lease, live, finish }) => {
    const records = { 'launch.json': launch, 'worker-claim.json': claim };
    if (arm === 'a') records['state.json'] = { ...state, agy: { pid: agy.pid, startedAt: null, command: null } };
    if (arm === 'b') {
      records['state.json'] = { ...state, agy: undefined };
      mkdirSync(join(dir, 'descendants.ndjson'));
    }
    if (arm === 'c') {
      records['state.json'] = '{';
      records['drain.json'] = { schemaVersion: 1, jobId, owner: 'worker', survivors: ledger };
    }
    setup(records);
    hold(SLOT);
    const run = await start();
    reaped(files(), 'failed', 'worker_lost');
    assert.ok(alive(agy.pid));
    assert.equal(live(), true);
    assert.equal(lease(SLOT)?.jobId, jobId);
    assert.equal(existsSync(join(dir, 'reap-drain.json')), false);
    finish(run, ['record']);
  });
}

const DAMAGED = Object.freeze({ 'launch.json': '{', 'state.json': '{' });

raceTest('T3o-a: the claim identifies a dead worker and the ledger identifies agy', { limits: SHORT_LOOK }, async ({ worker, agy, claim, ledger, setup, start, files, live, finish }) => {
  setup({ ...DAMAGED, 'worker-claim.json': claim, 'descendants.ndjson': ledger });
  const run = await start();
  const records = files();
  reaped(records, 'failed', 'worker_lost');
  assert.equal(records.reap.evidence.workerPid, worker.pid);
  await ended(agy);
  assert.equal(live(), false);
  finish(run, ['record']);
});

raceTest('T3o-b: a foreign process started well after the claim keeps its reused pid', { worker: 'none', agy: false, limits: SHORT_LOOK }, async ({ runtime, setup, start, files, finish }) => {
  const at = earlier(30_000);
  const foreign = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', runtime.base]);
  try {
    await readIdentity(foreign.pid);
    setup({ ...DAMAGED, 'worker-claim.json': { schemaVersion: 1, pid: foreign.pid, at } });
    const run = await start();
    const records = files();
    reaped(records, 'failed', 'worker_lost');
    assert.equal(records.reap.evidence.workerPid, foreign.pid);
    assert.ok(alive(foreign.pid));
    finish(run, ['record']);
  } finally {
    await stopStandIns(foreign);
  }
});

raceTest('T3o-c: an unreadable claim protects a healthy worker when state and launch are damaged', { worker: 'healthy', agy: false, limits: SHORT_LOOK }, async ({ worker, setup, start, files, live, finish }) => {
  setup({ ...DAMAGED, 'worker-claim.json': '{' });
  const run = await start();
  stillOpen(files());
  assert.equal(live(), true);
  assert.ok(alive(worker.pid));
  finish(run);
});

raceTest('T3o-d: a damaged claim past the heartbeat class cap allows closure', { worker: 'none', agy: false, limits: SHORT_LOOK }, async ({ dir, setup, start, files, live, finish }) => {
  setup({ ...DAMAGED, 'worker-claim.json': '{', heartbeat: '' });
  const old = new Date(earlier(bounds('review', PROFILES.review).classCapMs + 60_000));
  utimesSync(join(dir, 'heartbeat'), old, old);
  const run = await start();
  reaped(files(), 'failed', 'launch_failed');
  assert.equal(live(), false);
  finish(run, ['record']);
});

raceTest('T3p: an old claim bounds the first heartbeat when launch is unreadable', { worker: 'hung', agy: false, limits: { ...SHORT_LOOK, ackDeadlineMs: 1000 } }, async ({ worker, queued, claim, setup, start, files, live, finish }) => {
  setup({ 'launch.json': '{', 'state.json': queued, 'worker-claim.json': claim });
  const run = await start();
  reaped(files(), 'failed', 'launch_failed');
  await ended(worker);
  assert.equal(live(), false);
  finish(run, ['kill', 'delivered', 'record']);
});

raceTest('T3q: a cancellation arriving with launch at the second look gets its acknowledgment time', { worker: 'healthy', agy: false, limits: SHORT_LOOK }, async ({ worker, launch, setup, start, files, finish }) => {
  setup(DAMAGED);
  const event = 'second look state.json';
  const run = await start([moveAt(event, { 'launch.json': launch, 'cancel.json': { schemaVersion: 1, requestedBy: SESSION } })]);
  const records = files();
  reaped(records, 'cancelled', null);
  assert.ok(Date.parse(records.reap.at) >= Date.parse(records.cancel.requestedAt) + SHORT_LOOK.cancelAckMs);
  await ended(worker);
  finish(run, [event, 'kill', 'delivered', 'record']);
});

raceTest('T3r: an unreadable cancel on a fresh heartbeat still requires acknowledgment', { worker: 'hung', agy: false, limits: { ...SHORT_LOOK, cancelAckMs: 1000 } }, async ({ runtime, jobId, worker, state, launch, setup, start, files, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch, 'cancel.json': '{', heartbeat: '' });
  assert.equal(needsReaper(runtime.stateRoot, { jobId, workspaceKey: KEY }, bounds('review', PROFILES.review), Date.now()), true);
  const before = Date.now();
  const run = await start();
  const records = files();
  reaped(records, 'cancelled', null);
  assert.ok(Date.parse(records.reap.at) >= before + 1000);
  await ended(worker);
  finish(run, ['kill', 'delivered', 'record']);
});

raceTest('T3s: a named start preserves the result seen before the second read damages it', { agy: false, limits: SHORT_LOOK }, async ({ dir, state, launch, result, setup, start, files, live, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch, 'result.json': result });
  const run = await start([moveAt('second read', { 'result.json': '{' })], true);
  const records = files();
  assert.ok(records.unreadable.includes('result.json'));
  assert.equal(records.reap, undefined);
  assert.equal(existsSync(join(dir, 'reap.json')), false);
  assert.equal(live(), false);
  finish(run, ['second read']);
});

raceTest('T3t: an object in the worker pid cannot keep a pass running', { worker: 'none', agy: false, limits: SHORT_LOOK }, async ({ setup, start, files, live, finish }) => {
  setup({ 'state.json': { state: 'running', worker: { pid: {} } }, 'launch.json': '{' });
  const run = await start();
  reaped(files(), 'failed', 'launch_failed');
  assert.equal(live(), false);
  finish(run, ['second look state.json', 'record']);
});

raceTest('T3u: an unsearchable job folder does not prevent reclamation of another run slot', { agy: false, limits: SHORT_LOOK }, async ({ runtime, dir, state, launch, setup, hold, lease, start, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch });
  hold(SLOT);
  const jobId = 'review-accessible-000002';
  const worker = await deadIdentity(runtime);
  handJob(runtime, jobId, 'review', { 'state.json': runningState(jobId, 'review', worker), 'launch.json': launchOf(worker) });
  const other = { ...SLOT, key: 2 };
  assert.ok(takeLease(runtime.stateRoot, other, { jobId, workspaceKey: KEY, reaperId: null, sessionId: null, holder: worker }).taken);
  chmodSync(dir, 0o600);
  try {
    const run = await start();
    assert.equal(lease(other), null);
    assert.equal(hasLive(runtime.stateRoot, jobId), false);
    finish(run);
  } finally {
    chmodSync(dir, 0o700);
  }
});

raceTest('T3v: a gate with an unknown run keeps its live entry but loses the sent copies and raw log', { kind: 'gate', limits: SHORT_LOOK }, async ({ dir, agy, launch, claim, setup, start, files, live, finish }) => {
  setup({
    'launch.json': launch, 'state.json': '{', 'worker-claim.json': claim,
    'message.txt': 'masked message', 'prompt.ndjson': '{"type":"user"}\n', 'agy.log': 'a raw agy log line\n',
  });
  const run = await start([moveAt('second read', { 'request.json': '{' })]);
  const records = files();
  assert.ok(records.reap);
  assert.ok(records.unreadable.includes('request.json'));
  for (const name of ['message.txt', 'prompt.ndjson', 'agy.log', 'reap-drain.json']) assert.equal(existsSync(join(dir, name)), false, name);
  assert.ok(existsSync(join(dir, 'reap-agy-log.txt')));
  assert.equal(live(), true);
  assert.ok(alive(agy.pid));
  finish(run, ['second read', 'record']);
});

raceTest('T3w: a cancelled job retries its damaged result on the cancel bound', { agy: false, limits: { ...RACE_LIMITS, wedgeRereadMs: undefined, cancelAckMs: 1000 } }, async ({ state, launch, setup, start, files, finish }) => {
  setup({ 'state.json': state, 'launch.json': launch, 'cancel.json': oldCancel(), 'result.json': '{' });
  const before = performance.now();
  const run = await start();
  const elapsed = performance.now() - before;
  reaped(files(), 'failed', 'result_unreadable');
  assert.ok(elapsed < 15_000, `the pass took ${elapsed} ms`);
  finish(run, ['second look result.json', 'record']);
});

raceTest('needsReaper: only an old unacknowledged cancellation needs a pass with a fresh heartbeat', { worker: 'healthy', agy: false }, async ({ runtime, dir, jobId, state, launch, setup }) => {
  setup({ 'state.json': state, 'launch.json': launch });
  const due = () => needsReaper(runtime.stateRoot, { jobId, workspaceKey: KEY }, bounds('review', PROFILES.review), Date.now());
  assert.equal(due(), false);
  writeAtomic(join(dir, 'cancel.json'), oldCancel());
  assert.equal(due(), true);
  writeAtomic(join(dir, 'state.json'), { ...state, cancelAcknowledgedAt: earlier(1000) });
  assert.equal(due(), false);
});
