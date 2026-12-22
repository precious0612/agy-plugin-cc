// SPDX-License-Identifier: Apache-2.0
/** @file Checks the gate window on the cases of the gate-window review: the attribution of a path that two task jobs wrote, the job order, and the hash of a file beyond the digest budget. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, truncateSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { runGatedStop } from '../plugins/agy/scripts/lib/gate-hook.mjs';
import { msToIso } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { DIGEST_BYTE_LIMIT, buildWindow, markOf, takeMark } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { createMark, writeGate } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { SCHEMA_VERSION, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { makeTempDir } from './helpers.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const ENABLED_AT = '2026-12-01T00:00:00.000Z';
const OLDER_MS = Date.parse('2026-12-09T09:00:00.000Z');
const NEWER_MS = Date.parse('2026-12-10T09:30:00.000Z');

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const makeRepo = (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...args) => spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env: { ...process.env, HOME: base }, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(repo, 'src', 'shared.js'), 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return { base, repo, write: (name, text) => writeFileSync(join(repo, name), text) };
};

const markOfRepo = async (repo) => markOf((await takeMark(repo, 30_000)).snapshot, ENABLED_AT, 'setup');

const windowOf = async (repo, turnMark, jobs) => {
  const built = await buildWindow(repo, turnMark, jobs);
  assert.ok(built.ok, built.problem);
  return built.build.window;
};

const taskRecord = (jobId, startedMs, text) => ({
  jobId,
  running: false,
  startedAt: msToIso(startedMs),
  endedAt: msToIso(startedMs + 60_000),
  writes: [{ path: 'src/shared.js', digest: sha256(text) }],
  drift: null,
  changedPaths: [],
});

test('M4-gate#6: a path that the newer of two task jobs wrote last leaves the window, whatever the record order', async (t) => {
  const { repo, write } = makeRepo(t);
  const turnMark = await markOfRepo(repo);
  write('src/shared.js', 'newer content\n');
  const older = taskRecord('task-older-000000', OLDER_MS, 'older content\n');
  const newer = taskRecord('task-newer-000000', NEWER_MS, 'newer content\n');
  for (const jobs of [[older, newer], [newer, older]]) {
    const window = await windowOf(repo, turnMark, jobs);
    assert.deepEqual(window.paths, []);
    assert.deepEqual(window.jobPaths, [{ path: 'src/shared.js', jobId: 'task-newer-000000' }]);
  }
  write('src/shared.js', 'Claude edited it after both jobs\n');
  for (const jobs of [[older, newer], [newer, older]]) {
    const window = await windowOf(repo, turnMark, jobs);
    assert.deepEqual(window.paths.map((entry) => [entry.path, entry.flag]), [['src/shared.js', { kind: 'also_written', jobId: 'task-newer-000000' }]]);
  }
});

test('M4-gate#6: the gated Stop orders the jobs by their creation time, not by the text of the worker start time', async (t) => {
  const { base, repo, write } = makeRepo(t);
  const data = join(base, 'data', 'agy-inline');
  const stateRoot = join(data, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const workspace = workspaceKey(repo);
  ensureWorkspace(stateRoot, workspace);
  writeGate(stateRoot, workspace.key, { schemaVersion: SCHEMA_VERSION, enabledAt: ENABLED_AT, disclosureVersion: 'v1' });
  createMark(stateRoot, workspace.key, SESSION, await markOfRepo(repo));
  // WHY: Linux start texts carry clock ticks and a boot id, which no date parser reads, and the job ids sort against the creation order.
  const jobs = [
    ['task-zzolder-000000', OLDER_MS, '100@0f1e2d3c-aaaa-bbbb-cccc-000000000000'],
    ['task-aanewer-000000', NEWER_MS, '200@0f1e2d3c-aaaa-bbbb-cccc-000000000000'],
  ];
  for (const [id, createdMs, startedAt] of jobs) {
    const dir = join(stateRoot, 'workspaces', workspace.key, 'jobs', id);
    mkdirSync(dir, { recursive: true });
    const endedAt = msToIso(createdMs + 60_000);
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', sessionId: SESSION, workspaceKey: workspace.key, createdAt: msToIso(createdMs) }));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', state: 'completed', failureClass: null, completedAt: endedAt, worker: { pid: 1, startedAt, command: 'node' } }));
    writeFileSync(
      join(dir, 'result.json'),
      JSON.stringify({ schemaVersion: 1, jobId: id, kind: 'task', outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, task: { digests: [{ path: 'src/shared.js', digest: sha256(`${id}\n`) }], otherChanges: [] }, completedAt: endedAt }),
    );
  }
  write('src/shared.js', 'Claude edited it after both jobs\n');
  const launches = [];
  const launch = (request) => {
    launches.push(request.request);
    throw new Error('the test records the request only');
  };
  const deps = {
    env: { HOME: base, TMPDIR: base },
    cwd: repo,
    now: () => Date.parse('2026-12-10T10:00:00.000Z'),
    identity: async () => ({ pid: process.pid, startedAt: 'now', command: 'node' }),
    lease: async () => ({ status: 'taken', release: () => {} }),
    acceptedDisclosureVersions: () => ['v1'],
    redact: (text) => text,
    grants: () => [],
    launchGate: () => ({ ok: true, placement: { kind: 'hook' } }),
    activeJobs: () => [],
    firstRunNotice: () => null,
    predecessorOf: () => null,
    fixFor: () => null,
    launch,
  };
  await runGatedStop({ session_id: SESSION, cwd: repo, stop_hook_active: false }, data, () => 1000, deps);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].window.paths.map((entry) => [entry.path, entry.flag]), [['src/shared.js', { kind: 'also_written', jobId: 'task-aanewer-000000' }]]);
});

test('M4-gate#8: a content change of a file beyond the digest budget changes the window hash', async (t) => {
  const { repo, write } = makeRepo(t);
  const turnMark = await markOfRepo(repo);
  write('src/shared.js', 'edited\n');
  const big = join(repo, 'data.bin');
  writeFileSync(big, '');
  // WHY: a sparse file passes the byte budget of the digests without writing its bytes.
  truncateSync(big, DIGEST_BYTE_LIMIT + 1024 * 1024);
  utimesSync(big, new Date(Date.parse('2026-12-10T10:00:00.000Z')), new Date(Date.parse('2026-12-10T10:00:00.000Z')));
  const first = await windowOf(repo, turnMark, []);
  assert.deepEqual(first.paths.map((entry) => [entry.path, entry.digest === null]), [['data.bin', true], ['src/shared.js', false]]);
  assert.equal((await windowOf(repo, turnMark, [])).hash, first.hash, 'an untouched window keeps its hash');
  const fd = openSync(big, 'r+');
  writeSync(fd, 'changed bytes', 4096);
  closeSync(fd);
  utimesSync(big, new Date(Date.parse('2026-12-10T10:05:00.000Z')), new Date(Date.parse('2026-12-10T10:05:00.000Z')));
  const second = await windowOf(repo, turnMark, []);
  assert.equal(second.paths.find((entry) => entry.path === 'data.bin').digest, null);
  assert.notEqual(second.hash, first.hash, 'the rewritten file changes the hash');
});
