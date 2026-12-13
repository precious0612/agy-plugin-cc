// SPDX-License-Identifier: Apache-2.0
/** @file Checks the worker identity reads of the status scan: a worker pid that another process holds reads as gone, and each call reads at most four identities. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { PROVIDERS } from '../plugins/agy/scripts/lib/handlers/status.mjs';
import * as status from '../plugins/agy/scripts/lib/handlers/status.mjs';
import { identity } from '../plugins/agy/scripts/lib/process.mjs';
import { SESSIONS, captureRun, jobIdOf, makeViewRoot, readJsonIf, snapshot, writeJob } from './fixtures/state/G-view-fixtures.mjs';

const POSIX = process.platform !== 'win32';

// WHY: a fixture root has no live worker, so a stub stands in for the reaper start and no reaper process outlives a test.
const quietProviders = (extra = {}) => ({ ...PROVIDERS, startReaper: () => ({ started: false, requested: false }), ...extra });

const sleeper = (t) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return child;
};

const runningJob = (root, { random, worker, heartbeatAgeMs }) => {
  const createdMs = Date.now() - 5 * 60_000;
  const id = jobIdOf('task', createdMs, random);
  const dir = writeJob(root, { id, kind: 'task', sessionId: SESSIONS.a, createdMs, state: { state: 'running', phase: 'running', worker }, files: { heartbeat: '' } });
  const beatSeconds = (Date.now() - heartbeatAgeMs) / 1000;
  utimesSync(join(dir, 'heartbeat'), beatSeconds, beatSeconds);
  return { id, dir };
};

const statusCall = (root, args, providers, extra = {}) =>
  captureRun(() => status.run({ 'state-root': root.stateRoot, session: SESSIONS.a, args, ...extra }, {}, providers), root.repo);

test('M3-task-and-views#5: status reads the identity of a worker whose heartbeat is 40 s old, and a pid that another process holds reads as a lost worker', { skip: !POSIX }, async (t) => {
  const root = makeViewRoot(t);
  const other = sleeper(t);
  const foreign = runningJob(root, { random: 'idn001', worker: { pid: other.pid, pgid: null, startedAt: 'Thu Jan  1 00:00:00 2026', command: 'agy-companion' }, heartbeatAgeMs: 40_000 });
  const pending = await statusCall(root, undefined, quietProviders(), { inject: true });
  assert.equal(pending.code, 0, pending.stderr);
  assert.match(pending.stdout, new RegExp(`^\\| ${foreign.id} \\| rescue \\| terminal record pending \\|`, 'm'), 'the inject form shows the due reap without a write');
  assert.equal(readJsonIf(join(foreign.dir, 'reap.json')), undefined);
  const shown = await statusCall(root, foreign.id, quietProviders(), { json: true });
  assert.equal(shown.code, 0, shown.stderr);
  const { job } = JSON.parse(shown.stdout);
  assert.deepEqual([job.state, job.failureClass], ['failed', 'worker_lost']);
  const reap = readJsonIf(join(foreign.dir, 'reap.json'));
  assert.deepEqual([reap.failureClass, reap.evidence.workerIdentity], ['worker_lost', 'other']);
});

test('M3-task-and-views#5: a worker whose identity read matches its record keeps running after the read', { skip: !POSIX }, async (t) => {
  const root = makeViewRoot(t);
  const child = sleeper(t);
  const read = await identity(child.pid);
  assert.ok(read, 'the identity of the live child reads');
  const own = runningJob(root, { random: 'idn002', worker: { pid: child.pid, pgid: null, startedAt: read.startedAt, command: read.command }, heartbeatAgeMs: 40_000 });
  const before = snapshot(own.dir);
  const shown = await statusCall(root, own.id, quietProviders(), { json: true });
  assert.equal(JSON.parse(shown.stdout).job.state, 'running');
  assert.deepEqual(snapshot(own.dir), before, 'no reap.json for a worker that the read confirms');
});

test('M3-task-and-views#5: each call reads the identities of the four jobs with the oldest heartbeats and names the rest as not checked', { skip: !POSIX }, async (t) => {
  const root = makeViewRoot(t);
  const worker = { pid: process.pid, pgid: null, startedAt: 'recorded start', command: 'node' };
  const stale = [60, 50, 40, 30, 20].map((seconds, at) => runningJob(root, { random: `stl00${at}`, worker, heartbeatAgeMs: seconds * 1000 }));
  const fresh = runningJob(root, { random: 'frs001', worker, heartbeatAgeMs: 5000 });
  const reads = [];
  // WHY: every fixture job names this test process as its worker, so a stubbed read decides the identity and counts the reads.
  const providers = quietProviders({ identity: async (pid) => reads.push(pid) && { pid, startedAt: 'another start', command: 'node' } });
  const overview = await statusCall(root, '', providers, { json: true });
  assert.equal(overview.code, 0, overview.stderr);
  assert.equal(reads.length, 4, 'at most four identity reads per call');
  const states = Object.fromEntries(JSON.parse(overview.stdout).jobs.map((job) => [job.id, job.state]));
  assert.deepEqual(stale.slice(0, 4).map(({ id }) => states[id]), ['failed', 'failed', 'failed', 'failed'], 'the four oldest heartbeats read as lost workers');
  assert.deepEqual([states[stale[4].id], states[fresh.id]], ['running', 'running']);
  assert.ok(JSON.parse(overview.stdout).notices.includes(`${stale[4].id}: Liveness not checked in this call.`));
});
