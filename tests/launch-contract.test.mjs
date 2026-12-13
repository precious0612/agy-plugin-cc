// SPDX-License-Identifier: Apache-2.0
/** @file Checks the launch contract: a fast job id, records before the spawn, the worker pid, and the reap of a lost worker. */

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { alive, jobDirs, makeRuntime, readJson, runCompanion, settleJobs, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';

const launchBackground = (runtime) =>
  runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '--background', '--json']);

test('a background launch returns the job id within 5 s with the request, the queued state and the worker pid', async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_DELAY_MS: '200' } });
  const started = Date.now();
  const run = launchBackground(runtime);
  const elapsed = Date.now() - started;
  assert.equal(run.status, 0, run.stderr);
  assert.ok(elapsed < 5000, `the launch took ${elapsed} ms`);
  const { job } = JSON.parse(run.stdout);
  assert.match(job.id, /^review-[0-9a-z]+-[0-9a-z]{6}$/);
  const [dir] = jobDirs(runtime.stateRoot);
  assert.ok(dir.endsWith(job.id));
  const request = readJson(join(dir, 'request.json'));
  assert.deepEqual([request.kind, request.sessionId, request.profile], ['review', '11111111-1111-4111-8111-111111111111', 'review-read-only']);
  assert.ok(readJson(join(dir, 'state.json')), 'state.json exists');
  assert.ok(Number.isInteger(readJson(join(dir, 'launch.json')).workerPid));
  assert.ok(readJson(join(dir, 'assets', 'review-output.schema.json')).$comment === undefined, 'the asset copy has no provenance annotation');
  assert.ok(await settleJobs(runtime.stateRoot));
});

test('status writes reap.json and shows worker_lost when the worker dies before a terminal state', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_DELAY_MS: '1000' } });
  const { job } = JSON.parse(launchBackground(runtime).stdout);
  const [dir] = jobDirs(runtime.stateRoot);
  const running = await waitFor(() => readJson(join(dir, 'state.json'))?.agy?.pgid, 10_000);
  assert.ok(running, 'agy is running');
  const { workerPid } = readJson(join(dir, 'launch.json'));
  process.kill(workerPid, 'SIGKILL');
  await waitFor(() => !alive(workerPid), 5000);

  const status = runCompanion(runtime, ['status', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', job.id]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /failed \(worker_lost\)/);
  const reap = readJson(join(dir, 'reap.json'));
  assert.deepEqual([reap.state, reap.failureClass], ['failed', 'worker_lost']);
  assert.equal(readJson(join(dir, 'result.json')), undefined);
  // WHY: agy normally ends on its broken stdout pipe once the worker dies; the kill covers a slower end.
  try {
    process.kill(-running, 'SIGKILL');
  } catch (error) {
    assert.equal(error.code, 'ESRCH');
  }
  assert.ok(await waitFor(() => !alive(running), 5000), 'the orphaned agy group has ended');
});

test('status lists the jobs of the session, and --all keeps the lineage and names other sessions apart', async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  launchBackground(runtime);
  runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', '22222222-2222-4222-8222-222222222222', '--args', '--background']);
  assert.ok(await settleJobs(runtime.stateRoot));
  const mine = runCompanion(runtime, ['status', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '', '--json']);
  assert.equal(JSON.parse(mine.stdout).jobs.length, 1);
  const all = runCompanion(runtime, ['status', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '--all', '--json']);
  assert.deepEqual([JSON.parse(all.stdout).jobs.length, JSON.parse(all.stdout).otherSessions.finishedCount], [1, 1]);
});
