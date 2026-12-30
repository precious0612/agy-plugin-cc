// SPDX-License-Identifier: Apache-2.0
/** @file Checks the retention table on generated views and on an aged fixture root, the 512 MiB bound, pinned jobs and the trash rename. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JOB_FOLDER_SIZE_BOUND, RETENTION_ROWS, expired } from '../plugins/agy/scripts/lib/retention.mjs';
import { prune, pruneToTrash } from '../plugins/agy/scripts/lib/state-prune.mjs';
import { makeTempDir } from './helpers.mjs';
import { forAll } from './generators.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = 1_796_800_000_000;
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_SESSION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const view = (fields) => ({ workspaceKey: null, series: null, order: 0, sizeBytes: null, pinned: false, sinceMs: NOW, ...fields });

test('Retention: every age row expires a record exactly after its period, and a pinned record never', () => {
  forAll(400, 1001, (random) => {
    const kinds = Object.entries(RETENTION_ROWS).filter(([, row]) => row.ageMs !== undefined);
    const [kind, row] = kinds[Math.floor(random() * kinds.length)];
    const age = Math.floor(random() * 2 * row.ageMs);
    const pinned = random() < 0.2;
    const removals = expired([view({ kind, path: `/r/${kind}`, sinceMs: NOW - age, pinned })], NOW);
    assert.equal(removals.length, !pinned && age > row.ageMs ? 1 : 0, `${kind} at ${age}`);
    if (removals.length) assert.deepEqual(removals[0], { kind, path: `/r/${kind}`, reason: 'age', action: row.action });
  });
});

test('Retention: count rows keep the newest members of each series, pinned members keep their rank', () => {
  forAll(200, 1002, (random) => {
    const kinds = Object.entries(RETENTION_ROWS).filter(([, row]) => row.count !== undefined);
    const [kind, row] = kinds[Math.floor(random() * kinds.length)];
    const size = Math.floor(random() * (row.count + 10));
    const members = Array.from({ length: size }, (_, at) => view({ kind, path: `/r/${at}`, series: 's', order: at, pinned: random() < 0.1, sinceMs: NOW }));
    const removed = new Set(expired(members, NOW).map((removal) => removal.path));
    members.forEach((member) => {
      const beyond = member.order < size - row.count;
      assert.equal(removed.has(member.path), beyond && !member.pinned, `${kind} ${member.order} of ${size}`);
    });
  });
});

test('Retention: above 512 MiB the oldest unpinned terminal job folders go first until the rest fits', () => {
  forAll(150, 1003, (random) => {
    const folders = Array.from({ length: 2 + Math.floor(random() * 12) }, (_, at) =>
      view({ kind: random() < 0.3 ? 'gate-job-folder' : 'job-folder', path: `/w${at % 3}/${at}`, series: `w${at % 3}`, order: at, sinceMs: NOW - (20 - at) * HOUR, sizeBytes: Math.floor(random() * 200 * 1024 * 1024), pinned: random() < 0.15, sizeOnly: random() < 0.3 }),
    );
    const removals = expired(folders, NOW);
    assert.ok(removals.every((removal) => removal.reason === 'size'));
    const removed = new Set(removals.map((removal) => removal.path));
    const kept = folders.filter((folder) => !removed.has(folder.path));
    const keptBytes = kept.reduce((sum, folder) => sum + folder.sizeBytes, 0);
    const unpinnedKept = kept.filter((folder) => !folder.pinned);
    if (keptBytes > JOB_FOLDER_SIZE_BOUND) assert.equal(unpinnedKept.length, 0);
    const oldestKept = Math.min(...unpinnedKept.map((folder) => folder.sinceMs));
    folders.filter((folder) => removed.has(folder.path)).forEach((folder) => assert.ok(folder.sinceMs <= oldestKept));
    assert.ok(folders.filter((folder) => folder.pinned).every((folder) => !removed.has(folder.path)));
  });
});

test('Retention: a job folder of an unnamed workspace meets only the size bound, and the next-prune rows go at once', () => {
  const old = view({ kind: 'job-folder', path: '/other/old', series: 'other', sinceMs: NOW - 90 * DAY, sizeBytes: 10, sizeOnly: true });
  assert.deepEqual(expired([old], NOW), []);
  const removals = expired([view({ kind: 'trash-folder', path: '/t' }), view({ kind: 'gate-suspension', path: '/s' }), view({ kind: 'gate-suspension', path: '/p', pinned: true })], NOW);
  assert.deepEqual(removals.map((removal) => [removal.path, removal.reason, removal.action]), [
    ['/t', 'next-prune', 'delete'],
    ['/s', 'next-prune', 'delete'],
  ]);
});

const at = (path, ms) => utimesSync(path, ms / 1000, ms / 1000);

const writeRecord = (path, value, ms) => {
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  at(path, ms);
};

const terminalJob = (root, key, id, { kind = 'review', completedMs, folderBytes = 1024 }) => {
  const dir = join(root, 'workspaces', key, 'jobs', id);
  mkdirSync(dir, { recursive: true });
  writeRecord(join(dir, 'request.json'), { kind, sessionId: SESSION, createdAt: new Date(completedMs - MINUTE).toISOString() }, completedMs);
  writeRecord(join(dir, 'result.json'), { outcome: { state: 'completed' }, completedAt: new Date(completedMs).toISOString(), folderBytes }, completedMs);
  writeRecord(join(dir, 'state.json'), { state: 'completed', phase: 'done', completedAt: new Date(completedMs).toISOString() }, completedMs);
  return dir;
};

const sources = (overrides = {}) => ({
  listLive: () => ({ entries: [], invalid: [] }),
  listLeases: () => [],
  readGate: () => ({ status: 'valid', value: { enabledAt: new Date(NOW - DAY).toISOString() } }),
  pruneSessionFiles: () => [],
  ...overrides,
});

const agedRoot = (t) => {
  const root = makeTempDir(t);
  const expected = [];
  const expect = (path) => expected.push(path);
  const id = (prefix, n) => `${prefix}-${(NOW - n * HOUR).toString(36)}-${String(n).padStart(6, '0')}`;
  Array.from({ length: 52 }, (_, n) => terminalJob(root, 'w1', id('review', n + 1), { completedMs: NOW - (n + 1) * HOUR })).slice(50).forEach(expect);
  expect(terminalJob(root, 'w1', id('review', 24 * 31), { completedMs: NOW - 31 * DAY }));
  expect(terminalJob(root, 'w2', id('gate', 24 * 8), { kind: 'gate', completedMs: NOW - 8 * DAY }));
  terminalJob(root, 'w2', id('gate', 24 * 6), { kind: 'gate', completedMs: NOW - 6 * DAY });
  const open = join(root, 'workspaces', 'w2', 'jobs', id('task', 24 * 40));
  mkdirSync(open, { recursive: true });
  writeRecord(join(open, 'state.json'), { state: 'running', phase: 'agent' }, NOW - 40 * DAY);

  const transfers = join(root, 'workspaces', 'w1', 'transfers');
  ['pending', 'consents', join('ledger', 'k1'), join('ledger', 'k2')].forEach((folder) => mkdirSync(join(transfers, folder), { recursive: true }));
  writeRecord(join(transfers, 'pending', 'old.json'), '{}', NOW - 31 * MINUTE);
  expect(join(transfers, 'pending', 'old.json'));
  writeRecord(join(transfers, 'pending', 'new.json'), '{}', NOW - 5 * MINUTE);
  writeRecord(join(transfers, 'consents', 'old.json'), '{}', NOW - 31 * DAY);
  expect(join(transfers, 'consents', 'old.json'));
  writeRecord(join(transfers, 'consents', 'new.json'), '{}', NOW - DAY);
  [1, 2, 3].forEach((n) => writeRecord(join(transfers, 'ledger', 'k1', `${n}.json`), '{}', NOW - (4 - n) * DAY));
  expect(join(transfers, 'ledger', 'k1', '1.json'));
  [1].forEach((n) => writeRecord(join(transfers, 'ledger', 'k2', `${n}.json`), '{}', NOW - 91 * DAY));
  expect(join(transfers, 'ledger', 'k2', '1.json'));

  const gate = join(root, 'workspaces', 'w1', 'gate');
  mkdirSync(join(gate, 'sessions', SESSION, 'marks'), { recursive: true });
  mkdirSync(join(gate, 'sessions', OTHER_SESSION, 'marks'), { recursive: true });
  writeRecord(join(gate, 'sessions', SESSION, 'marks', '1.json'), '{}', NOW - 8 * DAY);
  at(join(gate, 'sessions', SESSION, 'marks'), NOW - 8 * DAY);
  at(join(gate, 'sessions', SESSION), NOW - 8 * DAY);
  expect(join(gate, 'sessions', SESSION));
  writeRecord(join(gate, 'sessions', OTHER_SESSION, 'marks', '1.json'), '{}', NOW - DAY);
  writeRecord(join(gate, `suspended-${NOW - DAY}.json`), '{}', NOW - DAY);
  writeRecord(join(gate, `suspended-${NOW - 9 * DAY}.json`), '{}', NOW - 9 * DAY);
  expect(join(gate, `suspended-${NOW - 9 * DAY}.json`));
  mkdirSync(join(root, 'workspaces', 'w1', 'trash', 'review-x-0badc0de'), { recursive: true });
  expect(join(root, 'workspaces', 'w1', 'trash', 'review-x-0badc0de'));

  const sessions = join(root, 'sessions');
  mkdirSync(join(sessions, SESSION), { recursive: true });
  Array.from({ length: 10 }, (_, n) => n + 1).forEach((n) => {
    writeRecord(join(sessions, SESSION, `start-${n}.json`), '{}', NOW - (11 - n) * HOUR);
    writeRecord(join(sessions, SESSION, `end-${n}.json`), '{}', NOW - (11 - n) * HOUR);
  });
  [1, 2].forEach((n) => ['start', 'end'].forEach((side) => expect(join(sessions, SESSION, `${side}-${n}.json`))));
  mkdirSync(join(sessions, OTHER_SESSION));
  writeRecord(join(sessions, OTHER_SESSION, 'start-1.json'), '{}', NOW - 31 * DAY);
  at(join(sessions, OTHER_SESSION), NOW - 31 * DAY);
  expect(join(sessions, OTHER_SESSION));

  mkdirSync(join(root, 'clear-halves'));
  writeRecord(join(root, 'clear-halves', `7-end-${SESSION}.json.claimed`), '{}', NOW - 61 * MINUTE);
  expect(join(root, 'clear-halves', `7-end-${SESSION}.json.claimed`));
  writeRecord(join(root, 'clear-halves', `7-start-${OTHER_SESSION}.json`), '{}', NOW - 59 * MINUTE);
  writeRecord(join(root, '.root.json.9-0123abcd.tmp'), '', NOW - 61 * MINUTE);
  expect(join(root, '.root.json.9-0123abcd.tmp'));
  writeRecord(join(root, 'sessions', SESSION, '.end-3.json.9-0123abce.tmp'), '', NOW - 59 * MINUTE);
  mkdirSync(join(root, 'trash', 'old-session-0badc0de'), { recursive: true });
  expect(join(root, 'trash', 'old-session-0badc0de'));
  return { root, expected, open };
};

test('Retention: an aged fixture root loses exactly the records that the retention table names', (t) => {
  const { root, expected, open } = agedRoot(t);
  const report = prune(root, null, NOW, sources());
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.removed.map((removal) => removal.path).sort(), expected.toSorted());
  expected.forEach((path) => assert.equal(existsSync(path), false, path));
  assert.ok(existsSync(open), 'a job that can still run stays');
  assert.equal(readdirSync(join(root, 'workspaces', 'w1', 'jobs')).length, 50);
  assert.deepEqual(readdirSync(join(root, 'workspaces', 'w1', 'trash')), []);
  assert.equal(readdirSync(join(root, 'sessions', SESSION)).filter((name) => name.startsWith('start-')).length, 8);
});

test('Prune: the 51st terminal job of a workspace keeps its folder while its live entry or a lease exists', (t) => {
  const root = makeTempDir(t);
  const dirs = Array.from({ length: 51 }, (_, n) => terminalJob(root, 'w', `review-${(NOW - (n + 1) * HOUR).toString(36)}-${String(n).padStart(6, '0')}`, { completedMs: NOW - (n + 1) * HOUR }));
  const oldest = dirs.at(-1);
  const oldestId = oldest.split(/[\\/]/).at(-1);
  const live = prune(root, 'w', NOW, sources({ listLive: () => ({ entries: [{ jobId: oldestId }], invalid: [] }) }));
  assert.deepEqual(live.removed, []);
  const leased = prune(root, 'w', NOW, sources({ listLeases: (stateRoot, key) => (key === 'w' ? [{ resource: { kind: 'write-slot', workspaceKey: 'w', key: null }, record: { jobId: oldestId } }] : []) }));
  assert.deepEqual(leased.removed, []);
  const unknown = prune(root, 'w', NOW, sources({ listLive: () => { throw new Error('not implemented: state-live.listLive'); } }));
  assert.deepEqual(unknown.removed, []);
  assert.match(unknown.skipped[0].reason, /every job folder kept/);
  const free = prune(root, 'w', NOW, sources());
  assert.deepEqual(free.removed.map((removal) => [removal.path, removal.reason]), [[oldest, 'count']]);
  assert.equal(existsSync(oldest), false);
});

const reviewRetentionFixture = (t) => {
  const root = makeTempDir(t);
  const review = (key, age, folderBytes) => {
    const completedMs = NOW - age;
    return terminalJob(root, key, `review-${completedMs.toString(36)}-000001`, { completedMs, folderBytes });
  };
  const kept = Array.from({ length: 50 }, (_, n) => review('mine', (n + 1) * HOUR));
  const aged = review('mine', 31 * DAY);
  const beyondCount = review('mine', 4 * DAY);
  const oversized = review('other', 3 * DAY, JOB_FOLDER_SIZE_BOUND);
  return { root, kept, expected: [[aged, 'age'], [beyondCount, 'count'], [oversized, 'size']] };
};

test('Prune: finished review jobs without delivery records expire by age, count and size', (t) => {
  const { root, kept, expected } = reviewRetentionFixture(t);
  const report = prune(root, 'mine', NOW, sources());
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.removed.map(({ path, reason }) => [path, reason]), expected);
  expected.forEach(([path]) => assert.equal(existsSync(path), false, path));
  kept.forEach((path) => assert.ok(existsSync(path), path));
});

test('Prune: jobs with delivery records from earlier builds obey the same age, count and size bounds', (t) => {
  const { root, kept, expected } = reviewRetentionFixture(t);
  const markedAt = NOW - HOUR;
  [...kept, ...expected.map(([path]) => path)].forEach((path) => {
    writeRecord(join(path, 'shown.json'), { schemaVersion: 1, at: new Date(markedAt).toISOString() }, markedAt);
  });
  const report = prune(root, 'mine', NOW, sources());
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.removed.map(({ path, reason }) => [path, reason]), expected);
  expected.forEach(([path]) => assert.equal(existsSync(path), false, path));
  kept.forEach((path) => assert.ok(existsSync(path), path));
});

test('Prune: an unreadable reference protects its job, and an unreadable lease protects every job', (t) => {
  const root = makeTempDir(t);
  const ids = [31, 32].map((n) => `review-${(NOW - n * DAY).toString(36)}-00000${n % 10}`);
  const dirs = ids.map((id, at) => terminalJob(root, 'w', id, { completedMs: NOW - (31 + at) * DAY }));
  const leaseless = sources({ listLeases: () => [{ resource: { kind: 'run-slot', workspaceKey: null, key: '1' }, record: null }] });
  const held = prune(root, 'w', NOW, leaseless);
  assert.deepEqual(held.removed, []);
  assert.match(held.skipped[0].reason, /every job folder kept/);
  const invalid = sources({ listLive: () => ({ entries: [], invalid: [{ name: `${ids[0]}.json`, problem: 'syntax' }] }) });
  assert.deepEqual(prune(root, 'w', NOW, invalid).removed.map((removal) => removal.path), [dirs[1]]);
  assert.ok(existsSync(dirs[0]));
});

test('Prune keeps a finished job with a corrupt record past the age, count and size bounds', (t) => {
  const root = makeTempDir(t);
  const corrupt = terminalJob(root, 'w', 'review-old-corrupt', { completedMs: NOW - 100 * DAY, folderBytes: 513 * 1024 * 1024 });
  const readable = terminalJob(root, 'w', 'review-old-readable', { completedMs: NOW - 99 * DAY });
  writeFileSync(join(corrupt, 'request.json'), '{');
  for (let n = 0; n < 51; n += 1) terminalJob(root, 'w', `review-recent-${n}`, { completedMs: NOW - (n + 1) * MINUTE });
  const report = prune(root, 'w', NOW, sources());
  assert.equal(report.removed.some(({ path }) => path === readable), true);
  assert.ok(existsSync(corrupt));
  assert.equal(report.removed.some(({ path }) => path === corrupt), false);
});

test('Retention: above 512 MiB the prune of one workspace removes the oldest terminal folders of the whole root first', (t) => {
  const root = makeTempDir(t);
  const half = 300 * 1024 * 1024;
  const older = terminalJob(root, 'other', `review-${(NOW - 3 * HOUR).toString(36)}-000001`, { completedMs: NOW - 3 * HOUR, folderBytes: half });
  const newer = terminalJob(root, 'mine', `review-${(NOW - HOUR).toString(36)}-000002`, { completedMs: NOW - HOUR, folderBytes: half });
  const report = prune(root, 'mine', NOW, sources());
  assert.deepEqual(report.removed.map((removal) => [removal.path, removal.reason]), [[older, 'size']]);
  assert.ok(existsSync(newer));
});

test('a gate suspension of the current enable time stays, and an unreadable gate state keeps every suspension', (t) => {
  const root = makeTempDir(t);
  const gate = join(root, 'workspaces', 'w', 'gate');
  mkdirSync(gate, { recursive: true });
  const enabledMs = NOW - DAY;
  writeRecord(join(gate, `suspended-${enabledMs}.json`), '{}', NOW - HOUR);
  writeRecord(join(gate, `suspended-${enabledMs - DAY}.json`), '{}', NOW - 2 * DAY);
  const kept = prune(root, 'w', NOW, sources({ readGate: () => ({ status: 'invalid', value: null, problem: 'schema' }) }));
  assert.deepEqual(kept.removed, []);
  assert.equal(kept.skipped.length, 1);
  const report = prune(root, 'w', NOW, sources());
  assert.deepEqual(report.removed.map((removal) => removal.path), [join(gate, `suspended-${enabledMs - DAY}.json`)]);
  const off = prune(root, 'w', NOW, sources({ readGate: () => ({ status: 'absent', value: null, problem: null }) }));
  assert.deepEqual(off.removed.map((removal) => removal.path), [join(gate, `suspended-${enabledMs}.json`)]);
});

test('the gate marks and states of each kept gate session folder go through the gate owner', (t) => {
  const root = makeTempDir(t);
  const folder = join(root, 'workspaces', 'w', 'gate', 'sessions', SESSION);
  mkdirSync(join(folder, 'marks'), { recursive: true });
  const calls = [];
  const report = prune(root, 'w', NOW, sources({
    pruneSessionFiles: (stateRoot, key, sessionId) => {
      calls.push([key, sessionId]);
      return [join(folder, 'marks', '1.json'), join(folder, 'states', '1.json')];
    },
  }));
  assert.deepEqual(calls, [['w', SESSION]]);
  assert.deepEqual(report.removed.map((removal) => removal.kind), ['gate-mark', 'gate-state']);
  const failing = prune(root, 'w', NOW, sources({ pruneSessionFiles: () => { throw new Error('not implemented: state-gate.pruneSessionFiles'); } }));
  assert.match(failing.skipped[0].reason, /not pruned/);
});

test('the trash rename moves a folder with one rename, and a failed rename leaves it for the next prune', (t) => {
  const root = makeTempDir(t);
  const dir = join(root, 'jobs', 'review-a-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'result.json'), '{}');
  const moved = pruneToTrash(dir, join(root, 'trash'));
  assert.match(moved, /review-a-1-[0-9a-f]{8}$/);
  assert.ok(existsSync(join(moved, 'result.json')));
  assert.equal(existsSync(dir), false);
  assert.equal(pruneToTrash(dir, join(root, 'trash')), null);
});
