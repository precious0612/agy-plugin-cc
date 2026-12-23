// SPDX-License-Identifier: Apache-2.0
/** @file Checks the size, contents and gate attribution of stored seed drift. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { compare } from '../plugins/agy/scripts/lib/fingerprint.mjs';
import { runGatedStop } from '../plugins/agy/scripts/lib/gate-hook.mjs';
import { msToIso } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { markOf, takeMark } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { driftRecord } from '../plugins/agy/scripts/lib/git.mjs';
import { seedKind } from '../plugins/agy/scripts/lib/kind-seed.mjs';
import { createMark, writeGate } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { SCHEMA_VERSION, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { forAll } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';

const JOB_ID = 'seed-mxbbbbbb-bbbbbb';
const OUTCOME = Object.freeze({ state: 'completed', failureClass: null, schemaErrors: [] });

const seedResult = (drift, workspaceRoot = '/repo') => seedKind.buildResult({
  jobId: JOB_ID,
  request: { kind: 'seed', workspaceRoot, handoffBytes: 12, payloadDigest: 'd'.repeat(64) },
  facts: { conversationId: 'seed-conversation', response: 'Acknowledged.' },
  outcome: OUTCOME,
  jobFacts: { drift },
  nonce: 'n',
}).payload;

const recordOf = (entries, budget, status = []) => ({
  head: 'a',
  takenAt: '2026-12-10T10:00:00.000Z',
  status,
  fingerprint: { entries: entries.slice(0, budget), count: entries.length, budget, partial: entries.length > budget },
});

const draw = (random, limit) => Math.floor(random() * limit);

const randomEntry = (random, path) => {
  const type = ['file', 'dir', 'link'][draw(random, 3)];
  return { path, type, size: type === 'dir' ? 0 : draw(random, 4096), mtimeMs: draw(random, 1000) };
};

const randomEntries = (random, prefix) => Array.from({ length: draw(random, 241) }, (_, index) => randomEntry(random, `${prefix}-${String(index).padStart(3, '0')}`));

test('stored seed drift caps each list from compare and keeps its full counts without workspace listings', () => {
  forAll(100, 0x5eed, (random) => {
    const added = randomEntries(random, 'added');
    const removed = randomEntries(random, 'removed');
    const shared = randomEntries(random, 'shared');
    const updated = shared.map((entry) => random() < 0.25 ? entry : randomEntry(random, entry.path));
    const budget = draw(random, 700);
    const before = recordOf([...removed, ...shared], budget);
    const after = recordOf([...added, ...updated], budget, [{ code: 'M ', path: 'staged-only.txt' }]);
    const { drift } = seedResult({ before, after });
    const { added: addedPaths, removed: removedPaths, modified, changed, partial } = compare(before.fingerprint, after.fingerprint);
    assert.deepEqual(drift.change, {
      changed,
      partial,
      added: addedPaths.slice(0, 100),
      removed: removedPaths.slice(0, 100),
      modified: modified.slice(0, 100),
      counts: { added: addedPaths.length, removed: removedPaths.length, modified: modified.length },
    });
    JSON.stringify(drift, (key, value) => {
      assert.notEqual(key, 'fingerprint');
      assert.notEqual(key, 'status');
      return value;
    });
  });
});

test('the gate attributes a changed file to the finished seed from its stored summary', async (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env: { ...process.env, HOME: base } });
  git('init', '-q');
  writeFileSync(join(repo, 'kept.txt'), 'kept\n');
  git('add', '-A');
  git('commit', '-qm', 'base');

  const sessionId = '11111111-1111-4111-8111-111111111111';
  const enabledAt = '2026-12-01T00:00:00.000Z';
  const now = Date.parse('2026-12-10T10:00:00.000Z');
  const data = join(base, 'data', 'agy-inline');
  const stateRoot = join(data, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const workspace = workspaceKey(repo);
  ensureWorkspace(stateRoot, workspace);
  writeGate(stateRoot, workspace.key, { schemaVersion: SCHEMA_VERSION, enabledAt, disclosureVersion: 'v1' });
  createMark(stateRoot, workspace.key, sessionId, markOf((await takeMark(repo, 30_000)).snapshot, enabledAt, 'setup'));

  const before = await driftRecord(repo);
  writeFileSync(join(repo, 'seed-hook.txt'), 'written during the seed\n');
  const payload = seedResult({ before, after: await driftRecord(repo) }, repo);
  const dir = join(stateRoot, 'workspaces', workspace.key, 'jobs', JOB_ID);
  mkdirSync(dir, { recursive: true });
  const completedAt = msToIso(now - 60_000);
  const record = { schemaVersion: SCHEMA_VERSION, jobId: JOB_ID };
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...record, kind: 'seed', sessionId, workspaceKey: workspace.key, createdAt: msToIso(now - 120_000) }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...record, state: OUTCOME.state, failureClass: OUTCOME.failureClass, completedAt }));
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ ...record, ...payload, outcome: OUTCOME, completedAt }));

  const launches = [];
  await runGatedStop({ session_id: sessionId, cwd: repo, stop_hook_active: false }, data, () => 1000, {
    env: { HOME: base, TMPDIR: base },
    cwd: repo,
    now: () => now,
    identity: async () => ({ pid: process.pid, startedAt: 'now', command: 'node' }),
    lease: async () => ({ status: 'taken', release: () => {} }),
    acceptedDisclosureVersions: () => ['v1'],
    redact: (value) => value,
    grants: () => [],
    launchGate: () => ({ ok: true, placement: { kind: 'hook' } }),
    activeJobs: () => [],
    firstRunNotice: () => null,
    predecessorOf: () => null,
    fixFor: () => null,
    launch: ({ request }) => {
      launches.push(request);
      throw new Error('the test records the request only');
    },
  });
  assert.equal(launches.length, 1);
  assert.deepEqual(Object.fromEntries(launches[0].window.paths.map(({ path, flag }) => [path, flag])), {
    'seed-hook.txt': { kind: 'changed_while_running', jobId: JOB_ID },
  });
});

test('stored drift stays below 100 KiB for 20,000 long paths whether none or all change', () => {
  const entries = Array.from({ length: 20_000 }, (_, index) => ({
    path: `${'a'.repeat(91)}/${String(index).padStart(5, '0')}.txt`,
    type: 'file',
    size: 1,
    mtimeMs: 0,
  }));
  const before = recordOf(entries, entries.length);
  const allChanged = recordOf(entries.map((entry) => ({ ...entry, size: 2 })), entries.length);
  const unchanged = seedResult({ before, after: before }).drift;
  const changed = seedResult({ before, after: allChanged }).drift;
  assert.equal(unchanged.change.counts.modified, 0);
  assert.equal(changed.change.counts.modified, entries.length);
  assert.ok(Buffer.byteLength(JSON.stringify(unchanged)) < 100 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(changed)) < 100 * 1024);
});

test('stored seed drift keeps only notes for available records when a listing is missing', () => {
  const before = recordOf([{ path: 'one.txt', type: 'file', size: 1, mtimeMs: 0 }], 1, [{ code: '??', path: 'one.txt' }]);
  const note = { head: before.head, takenAt: before.takenAt, count: 1, partial: false };
  assert.deepEqual(seedResult().drift, []);
  assert.deepEqual(seedResult({ before }).drift, [note]);
  assert.deepEqual(seedResult({ before, after: null }).drift, [note]);
  assert.deepEqual(seedResult({ before: null, after: before }).drift, [note]);
  assert.deepEqual(seedResult({ before, after: { head: 'b', status: [] } }).drift, [note, { head: 'b' }]);
});
