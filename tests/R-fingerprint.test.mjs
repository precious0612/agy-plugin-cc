// SPDX-License-Identifier: Apache-2.0
/** @file Checks the drift fingerprint: the listing of every entry without links and `.git`, the budget, the exclusion and the comparison. */

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compare, driftFingerprint } from '../plugins/agy/scripts/lib/fingerprint.mjs';
import { makeTempDir } from './helpers.mjs';
import { forAll } from './generators.mjs';

const POSIX = process.platform !== 'win32';

test('the fingerprint lists tracked, untracked and ignored entries with type and size, leaves .git out and follows no link', { skip: !POSIX }, async (t) => {
  const root = makeTempDir(t);
  mkdirSync(join(root, '.git', 'objects'), { recursive: true });
  mkdirSync(join(root, 'build'));
  writeFileSync(join(root, 'build', 'out.o'), 'xyz');
  writeFileSync(join(root, 'a.txt'), 'a');
  symlinkSync('/', join(root, 'root-link'));
  const print = await driftFingerprint(root, 100);
  assert.deepEqual(print.entries.map((entry) => [entry.path, entry.type, entry.size]), [['a.txt', 'file', 1], ['build', 'dir', 0], ['build/out.o', 'file', 3], ['root-link', 'link', print.entries[3].size]]);
  assert.deepEqual([print.count, print.partial], [4, false]);
});

test('a budget keeps counts beyond it and marks the listing partial, and an excluded folder stays out', async (t) => {
  const root = makeTempDir(t);
  for (let at = 0; at < 12; at += 1) writeFileSync(join(root, `f${at}`), '');
  mkdirSync(join(root, 'state', 'jobs'), { recursive: true });
  writeFileSync(join(root, 'state', 'jobs', 'x.json'), '{}');
  const cut = await driftFingerprint(root, 5, { exclude: [join(root, 'state')] });
  assert.deepEqual([cut.entries.length, cut.count, cut.partial], [5, 12, true]);
  const full = await driftFingerprint(root, 100, { exclude: [join(root, 'state')] });
  assert.ok(full.entries.every((entry) => !entry.path.startsWith('state')), 'the state root inside the repository stays out');
});

test('IT2 check Drift record: the comparison names added, removed and modified entries, and folders compare by type', async (t) => {
  const root = makeTempDir(t);
  writeFileSync(join(root, 'keep.txt'), 'k');
  writeFileSync(join(root, 'edit.txt'), 'e');
  writeFileSync(join(root, 'drop.txt'), 'd');
  mkdirSync(join(root, 'dir'));
  const before = await driftFingerprint(root, 100);
  writeFileSync(join(root, 'edit.txt'), 'edited');
  rmSync(join(root, 'drop.txt'));
  writeFileSync(join(root, 'dir', 'new.txt'), 'n');
  const after = await driftFingerprint(root, 100);
  assert.deepEqual(compare(before, after), { changed: true, added: ['dir/new.txt'], removed: ['drop.txt'], modified: ['edit.txt'], partial: false });
  assert.equal(compare(after, after).changed, false);
  const touched = join(root, 'keep.txt');
  utimesSync(touched, new Date(1_000_000), new Date(1_000_000));
  assert.deepEqual(compare(after, await driftFingerprint(root, 100)).modified, ['keep.txt'], 'a changed modification time counts');
});

test('a comparison with a partial listing counts only paths listed on both sides, so a shifted window adds and removes nothing', () => {
  const entry = (path, size = 1) => ({ path, type: 'file', size, mtimeMs: 1 });
  const before = { entries: [entry('a'), entry('b'), entry('c')], count: 5, budget: 3, partial: true };
  const shifted = { entries: [entry('a'), entry('b', 2), entry('new')], count: 6, budget: 3, partial: true };
  assert.deepEqual(compare(before, shifted), { changed: true, added: [], removed: [], modified: ['b'], partial: true });
  const sameCount = { entries: [entry('a'), entry('b'), entry('z')], count: 5, budget: 3, partial: true };
  assert.deepEqual(compare(before, sameCount), { changed: false, added: [], removed: [], modified: [], partial: true }, 'a window that moved without a change in the count or a listed entry is no drift');
  const full = { entries: [entry('a'), entry('b'), entry('c'), entry('d')], count: 4, budget: 100, partial: false };
  assert.deepEqual(compare(full, before).added, [], 'one partial side is enough');
});

test('one file added to a repository beyond the budget shows no false removal, wherever the walk meets it', async (t) => {
  for (const where of ['.', 'a', 'b', 'c']) {
    const root = makeTempDir(t);
    for (const folder of ['a', 'b', 'c']) {
      mkdirSync(join(root, folder));
      for (let at = 0; at < 4; at += 1) writeFileSync(join(root, folder, `f${at}.txt`), `${folder}${at}\n`);
    }
    const before = await driftFingerprint(root, 10);
    writeFileSync(join(root, where, 'new.txt'), 'new\n');
    const after = await driftFingerprint(root, 10);
    const change = compare(before, after);
    assert.deepEqual([change.partial, change.changed, change.added, change.removed], [true, true, [], []], `new.txt in ${where}`);
  }
});

test('generative: with a partial side, added and removed stay empty and modified holds only paths listed on both sides', () => {
  forAll(300, 11, (random) => {
    const universe = Array.from({ length: 12 }, (_, at) => `p${String(at).padStart(2, '0')}`);
    const listing = (sizeOf) => universe.filter(() => random() < 0.6).map((path) => ({ path, type: 'file', size: sizeOf(path), mtimeMs: 1 }));
    const touched = new Set(universe.filter(() => random() < 0.3));
    const before = { entries: listing(() => 1), count: 12 + Math.floor(random() * 3), budget: 8, partial: true };
    const after = { entries: listing((path) => (touched.has(path) ? 2 : 1)), count: 12 + Math.floor(random() * 3), budget: 8, partial: random() < 0.5 };
    const result = compare(before, after);
    const listedBoth = new Set(before.entries.map((entry) => entry.path).filter((path) => after.entries.some((entry) => entry.path === path)));
    assert.deepEqual([result.added, result.removed], [[], []]);
    assert.deepEqual(result.modified, [...listedBoth].filter((path) => touched.has(path)));
    assert.equal(result.changed, result.modified.length > 0 || before.count !== after.count);
  });
});

test('compare is symmetric in what it finds: every path lands in exactly one list or none', () => {
  forAll(200, 5, (random) => {
    const entries = (seed) => Array.from({ length: 6 }, (_, at) => ({ path: `p${at}`, type: 'file', size: Math.floor(random() * 3), mtimeMs: seed })).filter(() => random() < 0.7);
    const before = { entries: entries(1), count: 6, budget: 100, partial: false };
    const after = { entries: entries(1), count: 6, budget: 100, partial: false };
    const result = compare(before, after);
    const all = [...result.added, ...result.removed, ...result.modified];
    assert.equal(new Set(all).size, all.length);
    assert.equal(result.changed, all.length > 0);
  });
});
