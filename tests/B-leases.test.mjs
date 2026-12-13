// SPDX-License-Identifier: Apache-2.0
/** @file Checks the run budget across workspaces, the order of waiters for a freed slot, and the prune of job folders that the live index and the leases still name. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { releaseLease, takeLease } from '../plugins/agy/scripts/lib/state-leases.mjs';
import { addLive, removeLive } from '../plugins/agy/scripts/lib/state-live.mjs';
import { prune } from '../plugins/agy/scripts/lib/state-prune.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { POSIX, SESSION, bRuntime, jobsOldestFirst, launchReview, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { alive, readJson, waitFor } from './runtime-fixture.mjs';

test('IT3 check Parallel cap: six launches across two workspaces never run more than 3 agy processes, and freed slots go to the oldest waiter', { skip: !POSIX }, async (t) => {
  const runtime = bRuntime(t, { fixture: '1.5.20/B-hold-review', shorter: { heartbeatMs: 200, 'census.otherMs': 1000 } });
  const repo2 = join(runtime.base, 'repo2');
  mkdirSync(repo2);
  spawnSync('git', ['init', '-q', repo2], { env: { ...process.env, HOME: runtime.home } });
  // WHY: a review without a base ref reviews the working tree only when it holds a change; a clean repository without a default branch is a usage error.
  writeFileSync(join(repo2, 'notes.txt'), 'second workspace\n');
  // WHY: each run holds its slot after the user_input step until the test creates its release file, so the test and not the load of the machine decides when a slot frees: the first job ends first while the next three wait, and the oldest of them must take its slot.
  const releaseFirst = join(runtime.base, 'release-first');
  const releaseRest = join(runtime.base, 'release-rest');
  const jobs = Array.from({ length: 6 }, (_, at) =>
    launchReview(runtime, { cwd: at % 2 === 0 ? runtime.repo : repo2, env: { ...runtime.env, FAKE_AGY_HOLD_FILE: at === 0 ? releaseFirst : releaseRest } }),
  );
  const agyOf = ({ dir }) => readJson(join(dir, 'state.json'))?.agy?.pid;
  const phaseOf = ({ dir }) => readJson(join(dir, 'state.json'))?.phase;
  const slotsInUse = () => {
    try {
      return readdirSync(join(runtime.stateRoot, 'leases')).filter((name) => /^run-\d+\.json$/.test(name)).length;
    } catch {
      return 0;
    }
  };
  const peak = { agy: 0, slots: 0 };
  const sampler = setInterval(() => {
    peak.agy = Math.max(peak.agy, jobs.map(agyOf).filter((pid) => pid && alive(pid)).length);
    peak.slots = Math.max(peak.slots, slotsInUse());
  }, 20);
  t.after(() => clearInterval(sampler));
  assert.ok(await waitFor(() => slotsInUse() === 3 && jobs.slice(3).every((job) => phaseOf(job) === 'waiting-for-slot'), 60_000), 'three runs hold the budget while three jobs wait');
  writeFileSync(releaseFirst, '');
  assert.ok(await waitFor(() => agyOf(jobs[3]) !== undefined, 60_000), 'the oldest waiter takes the freed slot');
  assert.deepEqual(jobs.slice(4).map(agyOf), [undefined, undefined], 'the younger waiters still wait');
  writeFileSync(releaseRest, '');
  for (const { dir } of jobs) assert.equal((await terminalResult(dir, 60_000)).outcome.state, 'completed');
  clearInterval(sampler);
  assert.ok(peak.agy <= 3 && peak.slots <= 3, `peaks: ${JSON.stringify(peak)}`);
  assert.equal(peak.slots, 3, 'the budget was used in full');
  const ordered = jobsOldestFirst(runtime).map((dir) => Date.parse(readJson(join(dir, 'state.json')).agy.spawnedAt));
  assert.ok(ordered[3] < ordered[4] && ordered[3] < ordered[5], `the oldest waiter spawned first: ${ordered}`);
  assert.deepEqual(new Set(jobs.map(({ dir }) => readJson(join(dir, 'request.json')).workspaceKey)).size, 2);
  assert.deepEqual(await settleLeaks(runtime), []);
});

const HOUR = 3_600_000;
const KEY = 'repo-0000000000000000';

const writeRecord = (path, value, atMs) => {
  writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  utimesSync(path, new Date(atMs), new Date(atMs));
};

/**
 * Writes 51 terminal review folders of one workspace, the oldest last, as finished workers leave them.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {number} nowMs - The time of the prune.
 * @returns {{id: string, dir: string}[]} The jobs, newest first.
 */
const terminalJobs = (stateRoot, nowMs) =>
  Array.from({ length: 51 }, (_, n) => {
    const completedMs = nowMs - (n + 1) * HOUR;
    const id = `review-${completedMs.toString(36)}-${String(n).padStart(6, '0')}`;
    const dir = join(stateRoot, 'workspaces', KEY, 'jobs', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeRecord(join(dir, 'request.json'), { schemaVersion: 1, jobId: id, kind: 'review', sessionId: SESSION, workspaceKey: KEY, createdAt: new Date(completedMs - 60_000).toISOString() }, completedMs);
    writeRecord(join(dir, 'result.json'), { schemaVersion: 1, jobId: id, kind: 'review', outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, completedAt: new Date(completedMs).toISOString() }, completedMs);
    writeRecord(join(dir, 'state.json'), { schemaVersion: 1, jobId: id, state: 'completed', phase: 'done', completedAt: new Date(completedMs).toISOString() }, completedMs);
    return { id, dir };
  });

const pruneSetup = (t) => {
  const runtime = bRuntime(t);
  openRoot(runtime.stateRoot, { create: true });
  const nowMs = Date.now();
  const jobs = terminalJobs(runtime.stateRoot, nowMs);
  return { stateRoot: runtime.stateRoot, nowMs, oldest: jobs.at(-1) };
};

test('IT3 check Prune: the 51st terminal job keeps its folder while its live entry exists', (t) => {
  const { stateRoot, nowMs, oldest } = pruneSetup(t);
  assert.ok(addLive(stateRoot, { jobId: oldest.id, workspaceKey: KEY, kind: 'review', createdAt: new Date(nowMs).toISOString() }));
  assert.deepEqual(prune(stateRoot, KEY, nowMs).removed, [], 'the live entry keeps the folder');
  assert.ok(existsSync(oldest.dir));
  removeLive(stateRoot, oldest.id);
  assert.deepEqual(prune(stateRoot, KEY, nowMs).removed.map((removal) => [removal.path, removal.reason]), [[oldest.dir, 'count']]);
  assert.equal(existsSync(oldest.dir), false);
});

test('IT3 check Prune (lease part): the 51st terminal job keeps its folder while a lease names it', {}, (t) => {
  const { stateRoot, nowMs, oldest } = pruneSetup(t);
  const resource = { kind: 'conversation', workspaceKey: KEY, key: 'c-0001' };
  const holder = { pid: process.pid, startedAt: 'now', command: 'node' };
  assert.ok(takeLease(stateRoot, resource, { jobId: oldest.id, reaperId: null, sessionId: null, workspaceKey: KEY, holder }).taken);
  assert.deepEqual(prune(stateRoot, KEY, nowMs).removed, [], 'the lease keeps the folder');
  assert.ok(existsSync(oldest.dir));
  releaseLease(stateRoot, resource, holder);
  assert.deepEqual(prune(stateRoot, KEY, nowMs).removed.map((removal) => removal.path), [oldest.dir]);
});
