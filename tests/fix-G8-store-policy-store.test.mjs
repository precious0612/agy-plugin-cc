// SPDX-License-Identifier: Apache-2.0
/** @file Checks the store disciplines that the retention and the readers rely on: line caps, the recorded folder size, session-folder ages and job reads that race a prune. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultDeps } from '../plugins/agy/scripts/lib/gate-hook.mjs';
import { jobView } from '../plugins/agy/scripts/lib/job-control.mjs';
import { prune, pruneToTrash } from '../plugins/agy/scripts/lib/state-prune.mjs';
import * as store from '../plugins/agy/scripts/lib/state.mjs';
import { appendLine, listJobs, openRoot, readJobRecords } from '../plugins/agy/scripts/lib/state.mjs';
import { forAll } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';
import { makeRuntime, readJson, runCompanion } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEY = 'repo-0123456789abcdef';

const setTime = (path, ms) => utimesSync(path, ms / 1000, ms / 1000);
const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

test('GAP5#4: a line that would carry the file past its cap is refused, so one long line never lands whole', (t) => {
  const dir = makeTempDir(t);
  const file = join(dir, 'stderr.log');
  assert.equal(appendLine(file, 'first', 64), true);
  assert.equal(appendLine(file, 'x'.repeat(1000), 64), false, 'a line above the cap is refused below the cap');
  assert.equal(readFileSync(file, 'utf8'), 'first\n');
  assert.equal(appendLine(file, 'y'.repeat(64 - 6 - 1), 64), true, 'a line that fills the cap exactly lands');
  assert.equal(sizeOf(file), 64);
  assert.equal(appendLine(file, '', 64), false, 'a full file takes no further line');
  assert.equal(appendLine(join(dir, 'events.ndjson'), 'é'.repeat(40), 80), false, 'the cap counts bytes, not characters');
});

test('GAP5#4: whatever lines arrive, the file stays within its cap and holds only whole lines', (t) => {
  const dir = makeTempDir(t);
  forAll(150, 404, (random, index) => {
    const file = join(dir, `events-${index}.ndjson`);
    const cap = 1 + Math.floor(random() * 4096);
    const accepted = Array.from({ length: 1 + Math.floor(random() * 30) }, () => 'z'.repeat(Math.floor(random() * cap * 1.5))).filter((line) =>
      appendLine(file, line, cap),
    );
    assert.ok(sizeOf(file) <= cap, `${sizeOf(file)} > ${cap}`);
    assert.equal(sizeOf(file) === 0 ? '' : readFileSync(file, 'utf8'), accepted.map((line) => `${line}\n`).join(''));
  });
});

const terminalJobDir = (root, id, records) => {
  const dir = join(root, 'workspaces', KEY, 'jobs', id);
  mkdirSync(dir, { recursive: true });
  Object.entries(records).forEach(([name, value]) => writeFileSync(join(dir, name), JSON.stringify(value)));
  return dir;
};

test('M6#5: a listed job folder that a prune moved away reads as absent records, and the gate attribution drops it', (t) => {
  const root = makeTempDir(t);
  assert.ok(openRoot(root, { create: true }).ok);
  const id = `review-${Date.now().toString(36)}-000001`;
  terminalJobDir(root, id, { 'request.json': { kind: 'review', createdAt: new Date().toISOString() }, 'result.json': { outcome: { state: 'completed' } } });
  const [listed] = listJobs(root, { workspaceKey: KEY });
  assert.ok(pruneToTrash(listed.dir, join(root, 'workspaces', KEY, 'trash')), 'the prune moved the folder');
  const records = readJobRecords(listed.dir, listed.id);
  assert.deepEqual([records.request, records.result, records.state], [undefined, undefined, undefined]);
  assert.equal(typeof records.createdMs, 'number');
  assert.equal(jobView(records).kind, 'unknown');
  // WHY: a link to nothing stands for a listed name whose folder is gone by the time of the read.
  symlinkSync(join(root, 'gone'), join(root, 'workspaces', KEY, 'jobs', `review-${Date.now().toString(36)}-000002`));
  assert.deepEqual(defaultDeps({}, root).jobRecords(root, KEY, root, null), []);
});

test('M6#11: a session folder expires 30 days after its newest record, also after the prune deleted a record for count', (t) => {
  const root = makeTempDir(t);
  assert.ok(openRoot(root, { create: true }).ok);
  const now = Date.now();
  const folder = join(root, 'sessions', SESSION);
  mkdirSync(folder, { recursive: true });
  Array.from({ length: 9 }, (_, at) => {
    const path = join(folder, `start-${at + 1}.json`);
    writeFileSync(path, '{}');
    setTime(path, now - (29 * DAY_MS + (9 - at) * 60_000));
    return path;
  });
  setTime(folder, now - 29 * DAY_MS);
  const first = prune(root, null, now);
  assert.deepEqual(
    first.removed.map((removal) => [removal.kind, removal.reason]),
    [['start-record', 'count']],
  );
  assert.equal(readdirSync(folder).length, 8);
  const later = prune(root, null, now + 2 * DAY_MS);
  assert.ok(
    later.removed.some((removal) => removal.kind === 'session-folder' && removal.path === folder && removal.reason === 'age'),
    `the folder goes 30 days after its newest record: ${JSON.stringify(later.removed)}`,
  );
});

test('M6#11: an empty session folder keeps its own modification time as its age base', (t) => {
  const root = makeTempDir(t);
  assert.ok(openRoot(root, { create: true }).ok);
  const now = Date.now();
  const folder = join(root, 'sessions', SESSION);
  mkdirSync(folder, { recursive: true });
  setTime(folder, now - 10 * DAY_MS);
  assert.ok(!prune(root, null, now).removed.some((removal) => removal.path === folder));
  assert.ok(prune(root, null, now + 21 * DAY_MS).removed.some((removal) => removal.path === folder && removal.reason === 'age'));
});

test('M6#2: the recorded folder size sums the regular files that stay after the terminal state and follows no link', (t) => {
  const base = makeTempDir(t);
  const dir = join(base, 'job');
  mkdirSync(join(dir, 'context'), { recursive: true });
  mkdirSync(join(dir, 'probe'), { recursive: true });
  mkdirSync(join(dir, 'nested'), { recursive: true });
  writeFileSync(join(dir, 'events.ndjson'), 'a'.repeat(100));
  writeFileSync(join(dir, 'stderr.log'), 'b'.repeat(20));
  writeFileSync(join(dir, 'nested', 'part.json'), 'c'.repeat(7));
  for (const name of ['message.txt', 'handoff.txt', 'prompt.ndjson', 'agy.log', 'probe.log']) writeFileSync(join(dir, name), 'd'.repeat(1000));
  writeFileSync(join(dir, 'context', 'patch-1.diff'), 'e'.repeat(5000));
  writeFileSync(join(dir, 'probe', 'probe.ndjson'), 'f'.repeat(5000));
  writeFileSync(join(base, 'outside.bin'), 'g'.repeat(9000));
  symlinkSync(join(base, 'outside.bin'), join(dir, 'linked.bin'));
  assert.equal(store.jobFolderBytes(dir), 127);
  assert.equal(store.jobFolderBytes(join(base, 'missing')), 0, 'a folder that vanished measures 0');
});

test('M6#2: a finished review records its folder size in result.json', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const [job] = listJobs(runtime.stateRoot);
  const result = readJson(join(job.dir, 'result.json'));
  assert.ok(Number.isInteger(result.folderBytes) && result.folderBytes > 0, JSON.stringify(result.folderBytes));
});

const reapedJob = (root, id, endedMs, bytes) => {
  const dir = terminalJobDir(root, id, {
    'request.json': { kind: 'review', createdAt: new Date(endedMs - 60_000).toISOString() },
    'reap.json': { state: 'failed', failureClass: 'worker_lost', at: new Date(endedMs).toISOString() },
  });
  writeFileSync(join(dir, 'events.ndjson'), '');
  // WHY: a sparse file gives the folder its size without writing the bytes.
  truncateSync(join(dir, 'events.ndjson'), bytes);
  return dir;
};

test('M6#2: the size bound measures a terminal folder whose records hold no size, such as a reaped job', (t) => {
  const root = makeTempDir(t);
  assert.ok(openRoot(root, { create: true }).ok);
  const now = Date.now();
  const older = reapedJob(root, `review-${(now - 3 * 3600_000).toString(36)}-000001`, now - 3 * 3600_000, 300 * MIB);
  const newer = reapedJob(root, `review-${(now - 3600_000).toString(36)}-000002`, now - 3600_000, 300 * MIB);
  const report = prune(root, null, now);
  assert.deepEqual(
    report.removed.filter((removal) => removal.reason === 'size').map((removal) => removal.path),
    [older],
  );
  assert.deepEqual(listJobs(root).map((job) => job.dir), [newer]);
});
