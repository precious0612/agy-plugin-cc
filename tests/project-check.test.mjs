// SPDX-License-Identifier: Apache-2.0
/** @file Checks what the look at a project before and after an attempt says, also when it changes a lot, has gaps, or is gone. */

import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { textDigest } from '../plugins/agy/scripts/lib/canonical.mjs';
import { checkProject, takeBaseline } from '../plugins/agy/scripts/lib/project-check.mjs';
import { failing } from './records-stage.mjs';
import { checkRefusal, everythingIn, fill, projectOf, whileDisk } from './view-stage.mjs';

const BARE = { isRepository: false };
const FINAL = { isFinal: true, written: [] };
const FILES = Object.freeze({ 'src/a.txt': 'a', 'app.db': 'rows', 'data/old.csv': '1' });

const looked = async (t, files = FILES) => {
  const { base, root } = projectOf(t, files, BARE);
  const path = join(base, 'check.json');
  return { base, root, path, baseline: await takeBaseline(root, path) };
};
const countsOf = ({ verdict, isWhole, added, removed, changed }) => [verdict, isWhole, added.count, removed.count, changed.count];

test('a project that nobody touched reads as unchanged, and the look itself changes nothing in it', async (t) => {
  const { root, path, baseline } = await looked(t);
  const before = everythingIn(root);
  assert.equal(textDigest(readFileSync(path)), baseline.sha256, 'the file holds the baseline');
  const check = await checkProject(baseline, FINAL);
  assert.deepEqual([check.version, check.isFinal, check.before.sha256, countsOf(check.ordinary), countsOf(check.protected)], [1, true, baseline.sha256, ['unchanged', true, 0, 0, 0], ['unchanged', true, 0, 0, 0]]);
  assert.deepEqual([check.before.coverage.isWhole, check.after.coverage.isWhole, check.written], [true, true, { count: 0, first: [] }]);
  // What is known about the end of the programs and about the copy of agy stays as it was told, also without a baseline.
  for (const one of [baseline, null]) {
    const { isFinal, written } = await checkProject(one, { isFinal: false, written: null });
    assert.deepEqual([isFinal, written], [false, null]);
    assert.deepEqual((await checkProject(one, { ...FINAL, written: ['b', 'c'] })).written, { count: 2, first: ['b', 'c'] });
  }
  assert.deepEqual(everythingIn(root), before);
});

test('each change is named in its part, a protected one with the digests of its content', async (t) => {
  const { root, baseline } = await looked(t);
  writeFileSync(join(root, 'app.db'), 'ROWS');
  rmSync(join(root, 'data/old.csv'));
  fill(root, { 'data/new.csv': '2', 'src/b.txt': 'b' });
  const { ordinary, protected: guarded } = await checkProject(baseline, FINAL);
  assert.deepEqual([ordinary.verdict, ordinary.added, ordinary.removed.count, ordinary.changed.count], ['changed', { count: 1, first: [{ path: 'src/b.txt' }] }, 0, 0]);
  assert.deepEqual([guarded.verdict, guarded.changed.first, guarded.removed.first, guarded.added.first], [
    'changed', [{ path: 'app.db', before: textDigest('rows'), after: textDigest('ROWS') }], [{ path: 'data/old.csv', before: textDigest('1'), after: null }], [{ path: 'data/new.csv', before: null, after: textDigest('2') }],
  ]);
});

test('of very many changes a thousand are named and all are counted', async (t) => {
  const { root, baseline } = await looked(t);
  fill(root, Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`many/${index}.txt`, 'x'])));
  const { ordinary } = await checkProject(baseline, FINAL);
  // The folder itself is new as well.
  assert.deepEqual([ordinary.added.count, ordinary.added.first.length], [1002, 1000]);
});

test('a project that is gone, closed or was never looked at reads as unknown, and never as unchanged', async (t) => {
  const { base, root, baseline } = await looked(t);
  const unknown = ['unknown', false, 0, 0, 0];
  renameSync(root, join(base, 'elsewhere'));
  const gone = await checkProject(baseline, FINAL);
  assert.deepEqual([gone.after, gone.before.sha256, countsOf(gone.ordinary), countsOf(gone.protected)], [null, baseline.sha256, unknown, unknown]);
  renameSync(join(base, 'elsewhere'), root);
  const closed = await whileDisk('opendirSync', (call, path) => (String(path).startsWith(join(root, 'data')) ? failing('EACCES')() : call()), () => checkProject(baseline, FINAL));
  assert.deepEqual([countsOf(closed.protected), closed.after.coverage.isWhole], [unknown, false]);
  for (const missing of [null, { ok: false, code: 'view_unavailable' }]) {
    const never = await checkProject(missing, FINAL);
    assert.deepEqual([never.before, never.after, countsOf(never.ordinary), countsOf(never.protected)], [null, null, unknown, unknown]);
  }
  await assert.rejects(whileDisk('opendirSync', () => { throw new TypeError('a fault of the code'); }, () => checkProject(baseline, FINAL)), TypeError);
});

test('without a project or a place for the baseline there is a refusal without a path, and a large listing leaves what it has seen', async (t) => {
  const { base, root, path } = await looked(t);
  checkRefusal(await takeBaseline(join(base, 'nothing'), path), base, 'view_unavailable', /ENOENT/);
  checkRefusal(await takeBaseline(root, join(base, 'nothing', 'check.json')), base, 'view_unavailable', /ENOENT/);
  const { listing, sha256, ok } = await takeBaseline(root, path, 100);
  assert.deepEqual([ok, JSON.parse(readFileSync(path, 'utf8')), sha256 === textDigest(JSON.stringify(listing))], [true, { coverage: listing.coverage }, true]);
  // The comparison does not depend on the file.
  writeFileSync(join(root, 'app.db'), 'ROWS');
  assert.equal((await checkProject({ ok: true, root, listing, sha256 }, FINAL)).protected.changed.count, 1);
  // A project that is named by a link is looked at where it lies.
  symlinkSync(root, join(base, 'link'));
  assert.equal((await takeBaseline(join(base, 'link'), path)).root, root);
});
