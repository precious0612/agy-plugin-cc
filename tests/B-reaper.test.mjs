// SPDX-License-Identifier: Apache-2.0
/** @file Checks the reaper: wedged and dead workers, the acknowledgment deadline, provenance, its lease and requests, SessionStart, lease reclamation and the sandbox stop. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run as reapCommand } from '../plugins/agy/scripts/lib/handlers/reap.mjs';
import { commandLine, identity } from '../plugins/agy/scripts/lib/process.mjs';
import { needsReaper, startReaper } from '../plugins/agy/scripts/lib/reaper.mjs';
import { readLease, takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { addLive, hasLive } from '../plugins/agy/scripts/lib/state-live.mjs';
import { createExclusive, ensureWorkspace, openRoot, writeAtomic } from '../plugins/agy/scripts/lib/state.mjs';
import { POSIX, SESSION, bRuntime, callsOf, launchReview, ledgerOf, namesIn, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { makeTempDir, PLUGIN_ROOT, runNode, startNode } from './helpers.mjs';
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
const SESSION_HOOK = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');

const reap = (runtime, workspaceKey, jobId) =>
  runCompanion(runtime, ['reap', '--state-root', runtime.stateRoot, '--workspace', workspaceKey, ...(jobId ? ['--job', jobId] : [])], { timeout: 60_000 });

const requestOf = (dir) => readJson(join(dir, 'request.json'));

const toolRunning = async (dir) => {
  const found = await waitFor(() => ledgerOf(dir).some((entry) => entry.origin === 'tool'), 20_000);
  assert.ok(found, `the census recorded the tool process; ledger origins: ${JSON.stringify(ledgerOf(dir).map((entry) => entry.origin))}`);
};

const startDetached = (runtime, args) => {
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
  child.unref();
  runtime.extraPids.push(child.pid);
  return child;
};

const readIdentity = async (pid) => {
  for (let tries = 0; tries < 40; tries += 1) {
    const found = await identity(pid);
    if (found) return { pid: found.pid, startedAt: found.startedAt, command: found.command };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no identity for ${pid}`);
};

/**
 * Writes a job folder by hand, as a worker or a forger would leave it, with its live entry.
 *
 * @param {object} runtime - The test runtime.
 * @param {string} jobId - The job id.
 * @param {object} records - The records to write by file name.
 * @returns {string} The job folder.
 */
const handJob = (runtime, jobId, records) => {
  openRoot(runtime.stateRoot, { create: true });
  ensureWorkspace(runtime.stateRoot, { key: KEY, root: runtime.repo });
  const dir = join(runtime.stateRoot, 'workspaces', KEY, 'jobs', jobId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  writeAtomic(join(dir, 'request.json'), { schemaVersion: 1, jobId, kind: 'review', profile: 'review-read-only', sessionId: SESSION, workspaceKey: KEY, workspaceRoot: runtime.repo, createdAt });
  for (const [name, value] of Object.entries(records)) {
    if (name === 'descendants.ndjson') writeFileSync(join(dir, name), value.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    else writeAtomic(join(dir, name), value);
  }
  addLive(runtime.stateRoot, { jobId, workspaceKey: KEY, kind: 'review', createdAt });
  return dir;
};

const fakeWorker = (runtime, jobId) => startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', COMPANION, 'worker', '--state-root', runtime.stateRoot, '--job', jobId]);

const deadIdentity = async (runtime) => {
  const child = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', runtime.base]);
  const found = await readIdentity(child.pid);
  process.kill(child.pid, 'SIGKILL');
  await waitFor(() => !alive(child.pid), 3000);
  return found;
};

test('the reaper ends a job whose worker exited but its parent has not collected it', { skip: process.platform !== 'darwin' }, async (t) => {
  const jobId = 'review-exited-000001';
  // WHY: the shell execs into sleep, which never collects the background child's exit status.
  const parent = spawn('/bin/sh', ['-c', '/bin/sleep 0.1 & echo $!; exec /bin/sleep 30 >/dev/null'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => {
    if (parent.exitCode === null && parent.signalCode === null) process.kill(-parent.pid, 'SIGKILL');
  });
  const runtime = bRuntime(t, { shorter: FAST });
  const [output] = await once(parent.stdout, 'data');
  const pid = Number(String(output).trim());
  for (let tries = 0; tries < 40 && (await commandLine(pid)) !== '<defunct>'; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(await commandLine(pid), '<defunct>');
  const worker = await readIdentity(pid);
  const dir = handJob(runtime, jobId, {
    'state.json': { schemaVersion: 1, jobId, kind: 'review', state: 'running', worker },
  });
  const run = reap(runtime, KEY);
  assert.equal(run.status, 0, run.stderr);
  const terminal = readJson(join(dir, 'reap.json'));
  assert.deepEqual([terminal?.state, terminal?.failureClass, terminal?.evidence.workerPid], ['failed', 'worker_lost', pid]);
  assert.equal(hasLive(runtime.stateRoot, jobId), false);
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).signals, []);
});

test('a finished job with a living worker pid needs the reaper when its heartbeat is stale or missing', (t) => {
  const stateRoot = makeTempDir(t);
  const entry = { jobId: 'review-finished-000001', workspaceKey: KEY };
  const dir = join(stateRoot, 'workspaces', KEY, 'jobs', entry.jobId);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const limits = { heartbeatStaleMs: 1000, launchBoundMs: 4000, cancelAckMs: 1000 };
  const at = (ms) => new Date(now - ms).toISOString();
  const due = () => needsReaper(stateRoot, entry, limits, now);
  writeAtomic(join(dir, 'request.json'), { createdAt: at(2000) });
  writeAtomic(join(dir, 'reap.json'), { state: 'failed', failureClass: 'worker_lost' });
  writeAtomic(join(dir, 'state.json'), { state: 'running', worker: { pid: process.pid } });
  assert.equal(due(), true, 'a missing heartbeat needs a pass even without launch.json');
  writeAtomic(join(dir, 'launch.json'), { workerPid: process.pid, ackDeadline: at(-5000) });
  assert.equal(due(), true, 'a missing heartbeat needs a pass even before the acknowledgment deadline');
  const heartbeat = join(dir, 'heartbeat');
  writeFileSync(heartbeat, '');
  utimesSync(heartbeat, new Date(at(2000)), new Date(at(2000)));
  assert.equal(due(), true, 'a stale heartbeat needs a pass');
  writeAtomic(join(dir, 'cancel.json'), { requestedAt: at(2000) });
  utimesSync(heartbeat, new Date(now), new Date(now));
  assert.equal(due(), false, 'a fresh heartbeat needs no pass after a terminal record');

  writeAtomic(join(dir, 'state.json'), { state: 'running' });
  writeAtomic(join(dir, 'launch.json'), { ackDeadline: at(-5000) });
  assert.equal(due(), false, 'a job without a worker pid can still be within its launch bound');
  writeAtomic(join(dir, 'request.json'), { createdAt: at(5000) });
  assert.equal(due(), true, 'a job without a worker pid needs a pass after its launch bound');
});

test('IT3 check Wedged worker: a blocked worker gets SIGKILL to its group after two stale reads, and reap.json names worker_unresponsive', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir, jobId } = launchReview(runtime);
  await toolRunning(dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  process.kill(workerPid, 'SIGSTOP');
  await new Promise((resolve) => setTimeout(resolve, 1300));
  const run = reap(runtime, KEY === requestOf(dir).workspaceKey ? KEY : requestOf(dir).workspaceKey, jobId);
  assert.equal(run.status, 0, run.stderr);
  const record = readJson(join(dir, 'reap.json'));
  assert.deepEqual([record.state, record.failureClass, record.evidence.wedged], ['failed', 'worker_unresponsive', 'heartbeat']);
  assert.ok(await waitFor(() => !alive(workerPid) && !alive(agyPid), 5000), 'the worker group and agy ended');
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Wedged worker: a worker paused past the stale age that beats before the second read survives', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: { ...FAST, wedgeRereadMs: 1500 } });
  const { dir, jobId } = launchReview(runtime);
  await toolRunning(dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  process.kill(workerPid, 'SIGSTOP');
  await new Promise((resolve) => setTimeout(resolve, 1300));
  const reaper = startNode(COMPANION, ['reap', '--state-root', runtime.stateRoot, '--workspace', requestOf(dir).workspaceKey, '--job', jobId], { env: runtime.env, stdio: 'ignore' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  process.kill(workerPid, 'SIGCONT');
  await new Promise((resolve) => reaper.once('exit', resolve));
  assert.equal(readJson(join(dir, 'reap.json')), undefined, 'the reaper wrote no reap.json');
  assert.equal(alive(workerPid), true, 'the paused worker lives');
  createExclusive(join(dir, 'cancel.json'), { schemaVersion: 1, requestedAt: new Date().toISOString(), requestedBy: SESSION });
  assert.equal((await terminalResult(dir)).outcome.state, 'cancelled');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Acknowledgment deadline: a worker blocked before its first beat gets launch_failed and a kill', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  const jobId = 'review-ack-000001';
  const worker = fakeWorker(runtime, jobId);
  const spawnedAt = Date.now() - 5000;
  handJob(runtime, jobId, {
    'state.json': { schemaVersion: 1, jobId, kind: 'review', sessionId: SESSION, workspaceKey: KEY, state: 'queued', phase: 'queued', createdAt: new Date(spawnedAt).toISOString() },
    'launch.json': { schemaVersion: 1, workerPid: worker.pid, spawnedAt: new Date(spawnedAt).toISOString(), ackDeadline: new Date(spawnedAt + 1000).toISOString() },
  });
  const run = reap(runtime, KEY, jobId);
  assert.equal(run.status, 0, run.stderr);
  const dir = join(runtime.stateRoot, 'workspaces', KEY, 'jobs', jobId);
  assert.deepEqual([readJson(join(dir, 'reap.json')).state, readJson(join(dir, 'reap.json')).failureClass], ['failed', 'launch_failed']);
  assert.ok(await waitFor(() => !alive(worker.pid), 3000), 'the reaper killed the blocked worker');
  assert.deepEqual(await settleLeaks(runtime, 3000, runtime.extraPids), []);
});

test('IT7 check Terminal evidence (reaper part): a wedged worker after result.json is killed and reap-attempt names worker_unresponsive', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  const jobId = 'review-tev-000001';
  const worker = fakeWorker(runtime, jobId);
  const workerIdentity = await readIdentity(worker.pid);
  const at = new Date(Date.now() - 10_000).toISOString();
  const dir = handJob(runtime, jobId, {
    'state.json': { schemaVersion: 1, jobId, kind: 'review', sessionId: SESSION, workspaceKey: KEY, state: 'running', phase: 'review', createdAt: at, worker: { ...workerIdentity, pgid: worker.pid } },
    'launch.json': { schemaVersion: 1, workerPid: worker.pid, spawnedAt: at, ackDeadline: at },
    'result.json': { schemaVersion: 1, jobId, kind: 'review', outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, facts: null, rendered: '', completedAt: at },
  });
  const run = reap(runtime, KEY, jobId);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readJson(join(dir, 'reap.json')), undefined, 'the job keeps its outcome');
  const attempt = readJson(join(dir, 'reap-attempt-1.json'));
  assert.deepEqual([attempt.target, attempt.failureClass], ['worker', 'worker_unresponsive']);
  assert.ok(await waitFor(() => !alive(worker.pid), 3000));
  assert.deepEqual(await settleLeaks(runtime, 3000, runtime.extraPids), []);
});

test('IT3 check Provenance: a forged live entry naming an unrelated process as worker, agy and ledger member gets no signal', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  const jobId = 'review-forged-000001';
  const unrelated = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', runtime.base, 'B-unrelated']);
  const found = await readIdentity(unrelated.pid);
  const at = new Date(Date.now() - 10_000).toISOString();
  const dir = handJob(runtime, jobId, {
    'state.json': { schemaVersion: 1, jobId, kind: 'review', sessionId: SESSION, workspaceKey: KEY, state: 'running', phase: 'review', createdAt: at, worker: { ...found, pgid: found.pid }, agy: { ...found, pgid: found.pid, logPath: '/nowhere/agy.log' } },
    'launch.json': { schemaVersion: 1, workerPid: found.pid, spawnedAt: at, ackDeadline: at },
    'descendants.ndjson': [{ identity: found, parentPid: 1, pgid: found.pid, origin: 'tool', firstSeenAt: at, openStep: null }],
  });
  const run = reap(runtime, KEY, jobId);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(alive(unrelated.pid), true, 'the unrelated process got no signal');
  // WHY: a live process that fits the recorded identity but does not name the job is no proof that the worker is gone.
  for (const name of ['reap.json', 'reap-drain.json', 'reap-attempt-1.json']) assert.equal(readJson(join(dir, name)), undefined, name);
  assert.equal(hasLive(runtime.stateRoot, jobId), true, 'the job keeps its records and its live entry');
  process.kill(unrelated.pid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(unrelated.pid), 3000));
  assert.equal(reap(runtime, KEY, jobId).status, 0);
  assert.equal(readJson(join(dir, 'reap.json')).failureClass, 'worker_lost', 'once the process is gone, the next pass ends the job');
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).signals, []);
});

test('the reaper leaves the records of a foreign agy run in place', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  const jobId = 'review-foreign-000001';
  const unrelated = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', runtime.base, 'B-unrelated']);
  const found = await readIdentity(unrelated.pid);
  const at = new Date(Date.now() - 10_000).toISOString();
  const logPath = join(runtime.stateRoot, 'workspaces', KEY, 'jobs', jobId, 'agy.log');
  const dir = handJob(runtime, jobId, {
    'state.json': {
      schemaVersion: 1, jobId, kind: 'review', sessionId: SESSION, workspaceKey: KEY, state: 'running', phase: 'review', createdAt: at,
      worker: { ...found, startedAt: at, pgid: found.pid },
      agy: { ...found, pgid: found.pid, logPath },
    },
    'launch.json': { schemaVersion: 1, workerPid: found.pid, spawnedAt: at, ackDeadline: at },
    'descendants.ndjson': [{ identity: found, parentPid: 1, pgid: found.pid, origin: 'tool', firstSeenAt: at, openStep: null }],
  });
  writeAtomic(join(dir, 'request.json'), { ...requestOf(dir), kind: 'gate' });
  for (const name of ['agy.log', 'message.txt', 'prompt.ndjson']) writeFileSync(join(dir, name), `${name}\n`);
  const before = namesIn(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]);
  const run = reap(runtime, KEY, jobId);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(alive(unrelated.pid), true, 'the unrelated process still lives');
  assert.deepEqual(namesIn(dir).toSorted(), [...before.map(([name]) => name), 'reap.json'].toSorted());
  for (const [name, contents] of before) assert.equal(readFileSync(join(dir, name), 'utf8'), contents, name);
  assert.equal(readJson(join(dir, 'reap.json')).failureClass, 'worker_lost');
  assert.equal(hasLive(runtime.stateRoot, jobId), true);

  process.kill(unrelated.pid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(unrelated.pid), 3000));
  const next = reap(runtime, KEY, jobId);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(hasLive(runtime.stateRoot, jobId), false);
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).signals, []);
  for (const name of ['agy.log', 'message.txt', 'prompt.ndjson']) assert.equal(existsSync(join(dir, name)), false, name);
});

test('the reaper keeps a live entry when a living foreign agy has <defunct> in its arguments', { skip: !POSIX }, async (t) => {
  let agy;
  t.after(() => {
    agy?.kill('SIGKILL');
  });
  const runtime = bRuntime(t, { shorter: FAST });
  const jobId = 'review-marker-000001';
  agy = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', '--', '<defunct>', runtime.base]);
  const found = await readIdentity(agy.pid);
  const line = await commandLine(agy.pid);
  assert.match(line, /<defunct>/);
  assert.notEqual(line, '<defunct>');
  const worker = { ...found, startedAt: new Date(Date.now() - 10_000).toISOString() };
  const dir = handJob(runtime, jobId, {
    'state.json': { schemaVersion: 1, jobId, kind: 'review', state: 'running', worker, agy: { ...found, pgid: agy.pid } },
  });
  const run = reap(runtime, KEY);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(await commandLine(agy.pid), line, 'the foreign process still lives');
  assert.equal(readJson(join(dir, 'reap.json')).failureClass, 'worker_lost');
  assert.equal(hasLive(runtime.stateRoot, jobId), true);
  assert.deepEqual(namesIn(dir).filter((name) => name.startsWith('reap-attempt-')), []);
});

for (const owner of [null, 'worker', 'reaper']) {
  test(`a copied job keeps its log, live entry and leases while the original agy lives (${owner ?? 'no'} drain)`, { skip: !POSIX }, async (t) => {
    const runtime = bRuntime(t, { shorter: FAST });
    const original = { ...runtime, stateRoot: join(runtime.base, 'original') };
    const jobId = 'review-copy-000001';
    const logPath = join(original.stateRoot, 'workspaces', KEY, 'jobs', jobId, 'agy.log');
    const worker = await deadIdentity(runtime);
    const agy = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', '--', '--log-file', logPath]);
    const agyIdentity = await readIdentity(agy.pid);
    const at = new Date(Date.now() - 10_000).toISOString();
    const originalDir = handJob(original, jobId, {
      'state.json': { schemaVersion: 1, jobId, kind: 'review', state: 'running', worker, agy: { ...agyIdentity, pgid: agy.pid, logPath } },
      'launch.json': { schemaVersion: 1, workerPid: worker.pid, spawnedAt: at, ackDeadline: at },
    });
    const drainName = owner === 'worker' ? 'drain.json' : 'reap-drain.json';
    if (owner) {
      writeAtomic(join(originalDir, drainName), { schemaVersion: 1, jobId, owner, end: 'stop', pipesClosed: true, signals: [], survivors: [], unverified: [], finalCensus: { at, liveMembers: 0 }, failures: [], completedAt: at });
    }
    writeFileSync(logPath, 'raw log\n');
    const leases = [
      { kind: 'run-slot', workspaceKey: KEY, key: 1 },
      { kind: 'write-slot', workspaceKey: KEY, key: null },
      { kind: 'conversation', workspaceKey: KEY, key: 'c-0001' },
      { kind: 'transfer', workspaceKey: KEY, key: 'ledger' },
    ];
    for (const lease of leases) {
      assert.ok(takeLease(original.stateRoot, lease, { jobId, reaperId: null, sessionId: null, workspaceKey: KEY, holder: worker }).taken);
    }
    // Use the filtered copy path to preserve directory modes on Node 22.
    cpSync(original.stateRoot, runtime.stateRoot, { recursive: true, filter: () => true });
    const dir = join(runtime.stateRoot, 'workspaces', KEY, 'jobs', jobId);
    for (let pass = 0; pass < 4; pass += 1) {
      const run = reap(runtime, KEY, jobId);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(alive(agy.pid), true, 'the original agy still lives');
      const terminal = readJson(join(dir, 'reap.json'));
      assert.deepEqual([terminal?.failureClass, terminal?.evidence.workerPid], ['worker_lost', worker.pid]);
      assert.deepEqual(namesIn(dir).filter((name) => name.startsWith('reap-attempt-')), []);
      assert.deepEqual(readJson(join(dir, 'reap-drain.json')), readJson(join(originalDir, 'reap-drain.json')));
      assert.deepEqual(readJson(join(dir, 'drain.json')), readJson(join(originalDir, 'drain.json')));
      assert.equal(readFileSync(join(dir, 'agy.log'), 'utf8'), 'raw log\n');
      assert.equal(hasLive(runtime.stateRoot, jobId), true);
      for (const lease of leases) assert.deepEqual(readLease(runtime.stateRoot, lease), readLease(original.stateRoot, lease));
    }

    process.kill(agy.pid, 'SIGKILL');
    assert.ok(await waitFor(() => !alive(agy.pid), 3000));
    const next = reap(runtime, KEY, jobId);
    assert.equal(next.status, 0, next.stderr);
    assert.equal(hasLive(runtime.stateRoot, jobId), false);
    for (const lease of leases) assert.equal(readLease(runtime.stateRoot, lease), null);
  });
}

test('IT3 check Reaping without SessionEnd: status writes reap.json and the reaper ends the agy group and the descendants its census finds', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir, jobId } = launchReview(runtime);
  await toolRunning(dir);
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  // WHY: the fake agy appends its call record only after spawn() returns, which can follow the census that saw the process.
  assert.ok(await waitFor(() => callsOf(runtime).some((call) => call.kind === 'child'), 5000), 'the fake recorded the child call');
  const tool = callsOf(runtime).find((call) => call.kind === 'child').pid;
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 3000));
  const status = runCompanion(runtime, ['status', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', jobId]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(readJson(join(dir, 'reap.json')).failureClass, 'worker_lost');
  const run = reap(runtime, requestOf(dir).workspaceKey, jobId);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(await waitFor(() => !alive(agyPid) && !alive(tool), 5000), 'agy and the tool process ended');
  // WHY: the status read that wrote reap.json also starts the reaper, so the explicit reap may only leave a request; the holder writes the drain record.
  assert.ok(await waitFor(() => readJson(join(dir, 'reap-drain.json')), 10_000), 'the reaper wrote its drain record');
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Reaper lease: a lease left by a killed reaper is replaced after the stale age, and the stop finishes', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir, jobId } = launchReview(runtime);
  await toolRunning(dir);
  const key = requestOf(dir).workspaceKey;
  const stale = await deadIdentity(runtime);
  mkdirSync(join(runtime.stateRoot, 'workspaces', key, 'leases'), { recursive: true, mode: 0o700 });
  writeAtomic(join(runtime.stateRoot, 'workspaces', key, 'leases', 'reaper.json'), {
    schemaVersion: 1, name: 'reaper', jobId: null, reaperId: 'reaper-killed', sessionId: null, workspaceKey: key, holder: stale, takenAt: new Date(Date.now() - 5000).toISOString(),
  });
  const workerPid = readJson(join(dir, 'launch.json')).workerPid;
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 5000));
  const run = reap(runtime, key, jobId);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readJson(join(dir, 'reap-drain.json')).survivors, []);
  assert.equal(readLease(runtime.stateRoot, { kind: 'reaper', workspaceKey: key, key: null }), null, 'the new reaper released its lease');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Reaper lease: two reapers started together never write a record twice', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir, jobId } = launchReview(runtime);
  await toolRunning(dir);
  const workerPid = readJson(join(dir, 'launch.json')).workerPid;
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 5000));
  const args = ['reap', '--state-root', runtime.stateRoot, '--workspace', requestOf(dir).workspaceKey, '--job', jobId];
  const reapers = [startNode(COMPANION, args, { env: runtime.env, stdio: 'ignore' }), startNode(COMPANION, args, { env: runtime.env, stdio: 'ignore' })];
  await Promise.all(reapers.map((reaper) => new Promise((resolve) => reaper.once('exit', resolve))));
  const names = namesIn(dir);
  assert.deepEqual(names.filter((name) => name.startsWith('reap-attempt-')), ['reap-attempt-1.json']);
  assert.ok(names.includes('reap-drain.json') && names.includes('reap.json'));
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Busy reaper: a second start leaves a request that the holder serves within 2 s', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: { ...FAST, interruptGraceMs: 4000, terminateGraceMs: 1000 } });
  const busy = launchReview(runtime, { env: { ...runtime.env, FAKE_AGY_FIXTURE: '1.5.25/B-e26-unknown-open' } });
  const second = launchReview(runtime);
  await toolRunning(second.dir);
  assert.ok(await waitFor(() => readJson(join(busy.dir, 'state.json'))?.phase === 'review', 10_000));
  const key = requestOf(busy.dir).workspaceKey;
  const workerPids = [busy, second].map((job) => readJson(join(job.dir, 'launch.json')).workerPid);
  for (const workerPid of workerPids) process.kill(workerPid, 'SIGKILL');
  for (const workerPid of workerPids) assert.ok(await waitFor(() => !alive(workerPid), 5000));
  createExclusive(join(busy.dir, 'reap.json'), { schemaVersion: 1, state: 'failed', failureClass: 'worker_lost', at: new Date().toISOString(), evidence: {} });
  const holder = startNode(COMPANION, ['reap', '--state-root', runtime.stateRoot, '--workspace', key, '--job', busy.jobId], { env: runtime.env, stdio: 'ignore' });
  assert.ok(await waitFor(() => readLease(runtime.stateRoot, { kind: 'reaper', workspaceKey: key, key: null }) && callsOf(runtime).some((call) => call.kind === 'signal'), 10_000), 'the holder is stopping the busy run');
  createExclusive(join(second.dir, 'cancel.json'), { schemaVersion: 1, requestedAt: new Date().toISOString(), requestedBy: SESSION });
  createExclusive(join(second.dir, 'reap.json'), { schemaVersion: 1, state: 'cancelled', failureClass: null, at: new Date().toISOString(), evidence: {} });
  const requestedAt = Date.now();
  assert.deepEqual(startReaper(runtime.stateRoot, key, second.jobId, 'cancel'), { started: false, requested: true });
  assert.ok(await waitFor(() => readJson(join(second.dir, 'reap-attempt-1.json')), 10_000), 'the holder served the request');
  assert.ok(Date.parse(readJson(join(second.dir, 'reap-attempt-1.json')).at) - requestedAt < 2000, 'the holder served the request within 2 s');
  assert.ok(await waitFor(() => readJson(join(second.dir, 'reap-drain.json')), 10_000));
  assert.deepEqual(readJson(join(second.dir, 'reap-drain.json')).survivors, []);
  await new Promise((resolve) => holder.once('exit', resolve));
  assert.deepEqual(readJson(join(busy.dir, 'reap-drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

const hookRun = (runtime) =>
  runNode(SESSION_HOOK, ['SessionStart'], {
    env: { ...runtime.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: runtime.data },
    input: JSON.stringify({ session_id: SESSION, cwd: runtime.repo, source: 'startup' }),
    cwd: runtime.repo,
  });

test('IT3 check SessionStart reaper: a dead-worker entry starts the reaper, which ends agy and its child and removes the entry', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: FAST });
  const { dir, jobId } = launchReview(runtime);
  await toolRunning(dir);
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  // WHY: the fake agy appends its call record only after spawn() returns, which can follow the census that saw the process.
  assert.ok(await waitFor(() => callsOf(runtime).some((call) => call.kind === 'child'), 5000), 'the fake recorded the child call');
  const tool = callsOf(runtime).find((call) => call.kind === 'child').pid;
  const workerPid = readJson(join(dir, 'launch.json')).workerPid;
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 5000));
  const started = Date.now();
  const hook = hookRun(runtime);
  assert.equal(hook.status, 0, hook.stderr);
  assert.ok(Date.now() - started < 5000, 'the hook returns within its timeout');
  assert.ok(await waitFor(() => readJson(join(dir, 'reap-drain.json')), 20_000), 'the reaper wrote reap-drain.json');
  assert.ok(await waitFor(() => !existsSync(join(runtime.stateRoot, 'live', `${jobId}.json`)), 5000), 'the reaper removed the live entry');
  assert.ok(await waitFor(() => !alive(agyPid) && !alive(tool), 5000), 'agy and the tool process ended');
  assert.equal(callsOf(runtime).filter((call) => call.kind === 'stream').length, 1, 'no further agy run started');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check SessionStart reaper: a malformed or linked entry starts nothing; an entry without its job folder disappears', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  openRoot(runtime.stateRoot, { create: true });
  const live = join(runtime.stateRoot, 'live');
  mkdirSync(live, { recursive: true, mode: 0o700 });
  writeFileSync(join(live, 'review-bad-000001.json'), '{broken');
  writeFileSync(join(runtime.base, 'outside.json'), JSON.stringify({ schemaVersion: 1, jobId: 'review-link-000001', workspaceKey: 'other-0000000000000000', kind: 'review', createdAt: 'x' }));
  symlinkSync(join(runtime.base, 'outside.json'), join(live, 'review-link-000001.json'));
  const quiet = hookRun(runtime);
  assert.equal(quiet.status, 0, quiet.stderr);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'workspaces')), [], 'no reaper request and no reaper lease exist');
  addLive(runtime.stateRoot, { jobId: 'review-gone-000001', workspaceKey: KEY, kind: 'review', createdAt: new Date().toISOString() });
  assert.equal(hookRun(runtime).status, 0);
  assert.ok(await waitFor(() => !existsSync(join(live, 'review-gone-000001.json')), 15_000), 'the reaper removed the entry of the gone folder');
  assert.ok(existsSync(join(live, 'review-bad-000001.json')), 'the malformed entry stays untouched');
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT3 check Lease reclamation: a waiter in another workspace starts the reaper that reclaims the run slot of a killed worker', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.25/B-tool-group', shorter: { ...FAST, quietThresholdMs: 1500 } });
  const first = launchReview(runtime);
  await toolRunning(first.dir);
  const held = namesIn(join(runtime.stateRoot, 'leases'));
  assert.equal(held.length, 1, 'the first job holds one run slot');
  const own = await readIdentity(process.pid);
  for (const key of [1, 2, 3].filter((slot) => !held.includes(`run-${slot}.json`))) {
    takeLease(runtime.stateRoot, { kind: 'run-slot', workspaceKey: 'held-0000000000000000', key }, { jobId: `review-held-${key}`, reaperId: null, sessionId: null, workspaceKey: 'held-0000000000000000', holder: own });
  }
  process.kill(readJson(join(first.dir, 'launch.json')).workerPid, 'SIGKILL');
  const repo2 = join(runtime.base, 'repo2');
  mkdirSync(repo2);
  spawnSync('git', ['init', '-q', repo2], { env: { ...process.env, HOME: runtime.home } });
  // WHY: a review without a base ref reviews the working tree only when it holds a change; a clean repository without a default branch is a usage error.
  writeFileSync(join(repo2, 'notes.txt'), 'second workspace\n');
  const second = launchReview(runtime, { cwd: repo2, env: { ...runtime.env, FAKE_AGY_FIXTURE: '1.5.25/B-e25-quiet' } });
  assert.notEqual(requestOf(second.dir).workspaceKey, requestOf(first.dir).workspaceKey);
  assert.ok(await waitFor(() => readJson(join(first.dir, 'reap-drain.json')), 20_000), 'the reaper of the first workspace stopped the run');
  assert.equal(readJson(join(first.dir, 'reap.json')).failureClass, 'worker_lost');
  const result = await terminalResult(second.dir, 30_000);
  assert.ok(result.facts, 'the waiter took the reclaimed slot and ran agy');
  assert.deepEqual(readJson(join(first.dir, 'reap-drain.json')).survivors, []);
  assert.deepEqual(await settleLeaks(runtime), []);
});

test('IT7 check Conversation lease: a surviving agy keeps the lease and the live entry until the reaper ends it', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  const jobId = 'task-conv-000001';
  const dir = join(runtime.stateRoot, 'workspaces', KEY, 'jobs', jobId);
  const agy = startDetached(runtime, ['-e', 'setInterval(() => {}, 1 << 30)', '--', '--log-file', join(dir, 'agy.log')]);
  const agyIdentity = await readIdentity(agy.pid);
  const worker = await deadIdentity(runtime);
  const at = new Date(Date.now() - 10_000).toISOString();
  handJob(runtime, jobId, {
    'state.json': { schemaVersion: 1, jobId, kind: 'task', sessionId: SESSION, workspaceKey: KEY, state: 'completed', phase: 'done', createdAt: at, worker: { ...worker, pgid: worker.pid }, agy: { ...agyIdentity, pgid: agy.pid, logPath: join(dir, 'agy.log') } },
    'launch.json': { schemaVersion: 1, workerPid: worker.pid, spawnedAt: at, ackDeadline: at },
    'result.json': { schemaVersion: 1, jobId, kind: 'task', outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, facts: null, rendered: '', completedAt: at },
    'drain.json': { schemaVersion: 1, jobId, owner: 'worker', end: 'stop', pipesClosed: true, signals: [], survivors: [{ identity: agyIdentity, parentPid: 1, pgid: agy.pid, origin: 'agy', firstSeenAt: at, openStep: null }], unverified: [], finalCensus: { at, liveMembers: 1 }, failures: [], completedAt: at },
  });
  const conversation = { kind: 'conversation', workspaceKey: KEY, key: 'c-0001' };
  assert.ok(takeLease(runtime.stateRoot, conversation, { jobId, reaperId: null, sessionId: null, workspaceKey: KEY, holder: worker }).taken);
  const run = reap(runtime, KEY, jobId);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(await waitFor(() => !alive(agy.pid), 3000), 'the reaper ended the surviving agy');
  assert.equal(readLease(runtime.stateRoot, conversation), null, 'the reaper reclaimed the conversation lease');
  assert.equal(existsSync(join(runtime.stateRoot, 'live', `${jobId}.json`)), false);
  assert.equal(readJson(join(dir, 'reap-attempt-1.json')).target, 'agy');
  assert.deepEqual(await settleLeaks(runtime, 3000, runtime.extraPids), []);
});

const captured = async (call) => {
  const written = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => written.push(String(chunk)) > 0;
  try {
    return { code: await call(), text: written.join('') };
  } finally {
    process.stdout.write = write;
  }
};

test('IT5 check Sandbox stops (reap part): reap stops with sandbox_retry before any write or signal', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { shorter: FAST });
  openRoot(runtime.stateRoot, { create: true });
  const options = { 'state-root': runtime.stateRoot, workspace: KEY };
  const named = await captured(() => reapCommand(options, runtime.env, { sandboxed: () => true }));
  assert.equal(named.code, 1);
  assert.match(named.text, /^sandbox_retry: /);
  chmodSync(runtime.stateRoot, 0o500);
  const denied = await captured(() => reapCommand(options, runtime.env, { sandboxed: () => false })).finally(() => chmodSync(runtime.stateRoot, 0o700));
  assert.equal(denied.code, 1);
  assert.match(denied.text, /sandbox_retry/);
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'workspaces')), [], 'the refused reaper wrote nothing');
  assert.deepEqual(namesIn(join(runtime.stateRoot, 'leases')), []);
});
