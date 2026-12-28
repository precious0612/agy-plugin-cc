// SPDX-License-Identifier: Apache-2.0
/** @file Checks what a listing of a project holds, that a comparison of two never says more than they saw, and how a finished run is judged. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { compareInventories, reportOn } from '../plugins/agy/scripts/lib/inventory-rule.mjs';
import { takeInventory } from '../plugins/agy/scripts/lib/inventory.mjs';
import { judge } from '../plugins/agy/scripts/lib/judgments.mjs';
import { isListed, isProtected } from '../plugins/agy/scripts/lib/protected-rule.mjs';
import { isHiddenBy } from '../plugins/agy/scripts/lib/view-rule.mjs';
import { forAll, randomString } from './generators.mjs';
import { atFirst, failing } from './records-stage.mjs';
import { everythingIn, fill, projectOf, turnsOf, whileDisk, whileListed } from './view-stage.mjs';

const pick = (random, list) => list[Math.floor(random() * list.length)];
const some = (random, list, share = 0.5) => list.filter(() => random() < share);

test('a protected file stays protected in any folder, in any spelling and with any addition, and a program text is none', () => {
  forAll(2000, 361, (random) => {
    const above = Array.from({ length: Math.floor(random() * 4) }, () => `${randomString(random, 'abC-_ é', 6)}x/`).join('');
    const spelled = (text) => Array.from(text, (letter) => (random() < 0.3 ? letter.toUpperCase() : letter)).join('');
    const added = some(random, ['notes/', 'one.txt', 'src/deep/']);
    const kept = pick(random, ['app.db', 'x.sqlite3', 'model.safetensors', 'rows.parquet', 'data/a.txt', 'weights/deep/readme', '.git', '.git/config', '.git/config.worktree', '.git/hooks/pre-commit']);
    assert.equal(isProtected(`${above}${spelled(kept)}`, added), true, `${above}${kept}`);
    assert.equal(isProtected(`${above}${pick(random, ['main.mjs', 'database.py', 'db', 'my-data/x.md', '.gitignore', 'README'])}`, []), false);
  });
  const cases = {
    'notes/a': true, 'Notes/a': true, 'one.txt': true, 'one.txt.md': false, notable: false,
    // No folder is asked for, so these are links or files in the place of a folder that was added or that leads to an added place.
    notes: true, far: true, 'far/away': true, 'far/away/x': true, 'far/x': false,
    // What a database has not taken over yet, and what only looks like it.
    'app.db-wal': true, 'app.db-journal': true, 'one.txt-wal': true, 'app.db-shm': false, 'change-journal': false,
    '.git/index': false, '.git/x.db': true, 'sub/.GIT/hooks/a': true, '.GIT/a/.git/config': true, '.g\u200cit/data/x': true,
    // What Finder leaves in each folder is no data.
    'data/.DS_Store': false, 'data/deep/.DS_Store': false, 'data/.DS_Store.csv': true, 'data/DS_Store': true, 'notes/.DS_Store': true,
  };
  assert.deepEqual(Object.fromEntries(Object.keys(cases).map((path) => [path, isProtected(path, ['notes/', 'ONE.txt', 'far/away/'])])), cases);
  const listed = { '.git': true, '.git/hooks': true, '.git/Hooks/a': true, '.git/config': true, 'sub/.git/config': true, '.git/index': false, '.git/refs/hooks': false, 'sub/.git/x/y': false, 'src/a': true, '.github/hooks': true, '.GIT/index': true, '.g\u200cit/a': true };
  assert.deepEqual(Object.fromEntries(Object.keys(listed).map((path) => [path, isListed(path)])), listed);
});

test('a place that nobody could read hides what lies in it, also when not even its kind is known', () => {
  const isHidden = isHiddenBy(['a/', 'b/c', 'd']);
  assert.deepEqual(['a/x', 'a/x/y', 'b/c', 'b/c/x', 'd/x/y'].map(isHidden), [true, true, true, true, true]);
  assert.deepEqual(['a', 'ab', 'b', 'b/cd', 'b/x', 'x/d'].map(isHidden), [false, false, false, false, false, false]);
  assert.deepEqual([isHiddenBy(['./'])('any/thing'), isHiddenBy([])('any')], [true, false]);
});

const ORDINARY = ['a', 'src/a', 'src/deep/b', 'src/deep/c'];
const GUARDED = ['app.db', 'data/x', 'data/deep/y', '.git/config'];
const isBelow = (path, places) => places.some((place) => place === path || (place.endsWith('/') && path.startsWith(place)));

// A true state gives each path a content, a mode and a number that grows with each write.
const truthOf = (random, paths) => Object.fromEntries(some(random, paths, 0.8).map((path) => [path, { content: pick(random, ['1', '2']), mode: pick(random, ['m', 'm', 'x']), touch: pick(random, [0, 0, 1]) }]));

// What a component would list of it that cannot see everything.
const seenOf = (random, truth, { hidden, cut }) => {
  const listed = (path) => !hidden.some((place) => place.endsWith('/') && path.startsWith(place));
  const kept = (path, isCut) => listed(path) && !(isCut && random() < 0.5);
  const of = (paths, isCut, look) => Object.fromEntries(paths.filter((path) => truth[path] && kept(path, isCut)).map((path) => [path, look(path, truth[path])]));
  const stamp = ({ content, touch }) => `${content}:${touch}`;
  return {
    ordinary: of(ORDINARY, cut !== null, (path, state) => stamp(state)),
    protected: of(GUARDED, cut === 'names', (path, state) => ({ stamp: stamp(state), mode: state.mode, sha256: hidden.includes(path) ? null : state.content, isSettled: true })),
    coverage: { seen: 1, unreadable: hidden, cut, byTimes: 0, git: 'inside' },
  };
};

test('a comparison names only real changes, finds all of them when both listings are whole, and otherwise never says unchanged', () => {
  const met = { changed: 0, unchanged: 0, unknown: 0 };
  forAll(6000, 362, (random) => {
    const paths = [...ORDINARY, ...GUARDED];
    const before = truthOf(random, paths);
    const after = random() < 0.4 ? before : truthOf(random, paths);
    const gapsIn = () => ({ hidden: random() < 0.6 ? [] : some(random, ['src/', 'src/deep/', 'data/', 'app.db'], 0.3), cut: pick(random, [null, null, null, 'entries', 'names']) });
    const gaps = [gapsIn(), gapsIn()];
    const compared = compareInventories(seenOf(random, before, gaps[0]), seenOf(random, after, gaps[1]));
    for (const [part, own, isReal, isPossible] of [
      ['ordinary', ORDINARY, (one, two) => one.content !== two.content || one.touch !== two.touch, () => false],
      ['protected', GUARDED, (one, two) => one.content !== two.content || one.mode !== two.mode, (path, one, two) => gaps.some(({ hidden }) => hidden.includes(path)) && one.touch !== two.touch],
    ]) {
      const { verdict, isWhole, ...found } = compared[part];
      const real = {
        added: own.filter((path) => !before[path] && after[path]).sort(),
        removed: own.filter((path) => before[path] && !after[path]).sort(),
        changed: own.filter((path) => before[path] && after[path] && (isReal(before[path], after[path]) || isPossible(path, before[path], after[path]))).sort(),
      };
      for (const kind of Object.keys(real)) assert.ok(found[kind].every((path) => real[kind].includes(path)), `${part} ${kind}: ${found[kind]}`);
      const isFull = gaps.every(({ hidden, cut }) => hidden.length === 0 && (cut === null || (cut === 'entries' && part === 'protected')));
      assert.equal(isWhole, isFull);
      if (isFull) assert.deepEqual(found, real);
      const count = Object.values(found).flat().length;
      assert.equal(verdict, count > 0 ? 'changed' : ['unknown', 'unchanged'][Number(isFull)]);
      // Closed places hide nothing outside of them. One look must have met the name, and the other one must have been able to meet it.
      const [first, second] = gaps.map(({ hidden }) => hidden);
      const isMet = (path, hidden) => !isBelow(path, hidden.filter((place) => place.endsWith('/')));
      if (gaps.every(({ cut }) => cut === null)) {
        for (const path of real.added) assert.equal(found.added.includes(path), isMet(path, second) && !isBelow(path, first), `${path} added`);
        for (const path of real.removed) assert.equal(found.removed.includes(path), isMet(path, first) && !isBelow(path, second), `${path} removed`);
      }
      met[verdict] += 1;
    }
  });
  assert.ok(Object.values(met).every((count) => count > 500), JSON.stringify(met));
});

test('a listing holds every entry and the content of the protected ones, leaves the inner data of git out and changes nothing', async (t) => {
  const { root } = projectOf(t, { 'src/a.js': 'a', 'app.db': 'rows', 'deep/one/two': '2', 'link.txt': { link: 'src/a.js' }, 'data/big': 'b', 'sub/.git': 'gitdir: ../elsewhere\n', __proto__: 'p' });
  fill(root, { '.git/hooks/pre-commit': { run: 'exit 0' } });
  const start = everythingIn(root);
  const { ordinary, protected: guarded, coverage } = await takeInventory(root);
  assert.deepEqual(everythingIn(root), start);
  assert.deepEqual(Object.keys(ordinary).filter((path) => !path.startsWith('.git/')).sort(), ['.git', 'data', 'deep', 'deep/one', 'deep/one/two', 'link.txt', 'src', 'src/a.js', 'sub']);
  assert.deepEqual(Object.keys(ordinary).filter((path) => path.startsWith('.git/')), ['.git/hooks']);
  const own = Object.keys(guarded).filter((path) => !path.endsWith('.sample')).sort();
  assert.deepEqual(own, ['.git/config', '.git/hooks/pre-commit', 'app.db', 'data/big', 'sub/.git']);
  assert.equal(guarded['data/big'].sha256, '3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d');
  assert.deepEqual([coverage.unreadable, coverage.cut, coverage.byTimes, coverage.git], [[], null, 0, 'inside']);
  const again = compareInventories({ ordinary, protected: guarded, coverage }, JSON.parse(JSON.stringify(await takeInventory(root))));
  assert.deepEqual([again.ordinary.verdict, again.protected.verdict], ['unchanged', 'unchanged']);
});

test('a hook that is switched on, linked or led elsewhere is found, and so is a link in the place of data', async (t) => {
  const { root } = projectOf(t, { 'data/x': 'x', 'src/a': 'a', 'app.db': 'rows', 'src/tool': 't' });
  fill(root, { '.git/hooks/commit-msg': 'exit 0', '.git/hooks/post-merge': { link: '../../src/tool' } });
  const before = await takeInventory(root);
  chmodSync(join(root, '.git/hooks/commit-msg'), 0o755);
  unlinkSync(join(root, '.git/hooks/post-merge'));
  symlinkSync('../../src/a', join(root, '.git/hooks/post-merge'));
  symlinkSync('../../src/tool', join(root, '.git/hooks/pre-push'));
  renameSync(join(root, 'data'), join(root, 'elsewhere'));
  symlinkSync('elsewhere', join(root, 'data'));
  // A new time alone changes no content.
  utimesSync(join(root, 'app.db'), 1, 1);
  const { protected: guarded } = compareInventories(before, await takeInventory(root));
  assert.deepEqual([guarded.verdict, guarded.changed, guarded.added, guarded.removed], ['changed', ['.git/hooks/commit-msg', '.git/hooks/post-merge'], ['.git/hooks/pre-push', 'data'], ['data/x']]);
});

test('an added folder that is a link cannot be led elsewhere unnoticed, and a change that a database keeps beside itself is found', async (t) => {
  const { root } = projectOf(t, { 'one/secret': '1', 'two/secret': '2', private: { link: 'one' }, 'app.db': 'rows', 'app.db-wal': 'w1' }, { isRepository: false });
  const list = () => takeInventory(root, { added: ['private/'] });
  const before = await list();
  unlinkSync(join(root, 'private'));
  symlinkSync('two', join(root, 'private'));
  writeFileSync(join(root, 'app.db-wal'), 'w2');
  const { protected: guarded } = compareInventories(before, await list());
  assert.deepEqual([guarded.verdict, guarded.changed], ['changed', ['app.db-wal', 'private']]);
});

test('a path longer than the system takes is a gap, and the listing goes on', async (t) => {
  const { root } = projectOf(t, { a: 'a', 'z.db': 'z' }, { isRepository: false });
  const far = join(root, 'far');
  const denied = (call, path) => (String(path) === far ? failing('ENAMETOOLONG')() : call());
  fill(root, { 'far/x': 'x' });
  const { ordinary, protected: guarded, coverage } = await whileDisk('lstatSync', denied, () => takeInventory(root));
  assert.deepEqual([Object.keys(ordinary), Object.keys(guarded), coverage.unreadable], [['a'], ['z.db'], ['far']]);
});

test('a pipe in the place of a protected file is compared by its identity and never waited for', async (t) => {
  const { root } = projectOf(t, { 'app.db': 'rows' }, { isRepository: false });
  const before = await takeInventory(root);
  rmSync(join(root, 'app.db'));
  execFileSync('mkfifo', [join(root, 'app.db')]);
  const after = await takeInventory(root);
  assert.deepEqual([after.protected['app.db'].sha256, after.coverage.unreadable, after.coverage.byTimes], [null, [], 0]);
  assert.deepEqual([before, after].map((earlier) => compareInventories(earlier, after).protected.verdict), ['changed', 'unchanged']);
});

test('a protected file is read again only when its times moved or cannot be trusted yet', async (t) => {
  const { root } = projectOf(t, { 'app.db': 'rows', 'b.db': 'b' }, { isRepository: false });
  const reads = async (act) => {
    const opened = [];
    const inventory = await whileDisk('openSync', (call, path) => { opened.push(String(path).slice(root.length + 1)); return call(); }, act);
    return { inventory, opened: opened.sort() };
  };
  const young = await reads(() => takeInventory(root));
  assert.deepEqual((await reads(() => takeInventory(root, { earlier: young.inventory }))).opened, ['app.db', 'b.db'], 'a write of the same moment could have left no trace');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10_000 });
  const old = await takeInventory(root);
  const known = await reads(() => takeInventory(root, { earlier: old }));
  assert.deepEqual([known.opened, known.inventory.protected], [[], old.protected]);
  writeFileSync(join(root, 'b.db'), 'B');
  const moved = await reads(() => takeInventory(root, { earlier: old }));
  assert.deepEqual([moved.opened, compareInventories(old, moved.inventory).protected.changed], [['b.db'], ['b.db']]);
  // An earlier look that could not read the file is no reason to leave it out now.
  const closed = await whileDisk('openSync', failing('EACCES'), () => takeInventory(root));
  assert.deepEqual((await reads(() => takeInventory(root, { earlier: closed }))).opened, ['app.db', 'b.db']);
});

test('what is too large to be read is compared by its times, and the report says so', async (t) => {
  const { root } = projectOf(t, { 'big.db': 'x'.repeat(100), 'small.db': 's' }, { isRepository: false });
  const list = (bytes) => takeInventory(root, { limits: { bytes } });
  assert.deepEqual([(await list(101)).coverage.byTimes, (await list(100)).coverage.byTimes], [0, 1]);
  const before = await list(50);
  assert.deepEqual([before.protected['big.db'].sha256, before.coverage.byTimes, compareInventories(before, await list(50)).protected.verdict], [null, 1, 'unchanged']);
  assert.match(reportOn(before.coverage).unknown[0], /^1 large protected files are compared by identity, size and times/);
  appendFileSync(join(root, 'big.db'), 'y');
  assert.deepEqual(compareInventories(before, await list(50)).protected.changed, ['big.db']);
});

test('what changes, vanishes or is closed during the look is named, and another failure of the disk ends it', async (t) => {
  const files = { 'app.db': 'rows', 'src/a': 'a', 'src/b': 'b' };
  const { root } = projectOf(t, files, { isRepository: false });
  const [data, folder] = [join(root, 'app.db'), join(root, 'src')];
  const isAt = (place) => (path) => String(path).replace(/\/$/, '') === place;
  const cases = [
    ['openSync', atFirst(isAt(data), (call) => { appendFileSync(data, 'more'); return call(); }), ['app.db']],
    ['openSync', atFirst(isAt(data), (call) => { rmSync(data); return call(); }), ['app.db']],
    ['openSync', atFirst(isAt(data), failing('EPERM')), ['app.db']],
    ['lstatSync', atFirst(isAt(join(folder, 'a')), failing('EACCES')), ['src/a']],
    ['opendirSync', atFirst(isAt(folder), failing('EACCES')), ['src/']],
    // What is gone was no part of the project any more.
    ['opendirSync', atFirst(isAt(folder), failing('ENOENT')), []],
    ['lstatSync', atFirst(isAt(join(folder, 'a')), failing('ENOENT')), []],
  ];
  for (const [name, replacement, expected] of cases) {
    fill(root, files);
    const { coverage } = await whileDisk(name, replacement, () => takeInventory(root));
    assert.deepEqual(coverage.unreadable, expected, `${name} ${expected}`);
  }
  fill(root, files);
  for (const [name, place] of [['lstatSync', data], ['openSync', data], ['opendirSync', folder]]) {
    await assert.rejects(whileDisk(name, atFirst(isAt(place), failing('EIO')), () => takeInventory(root)), { code: 'EIO' });
  }
  for (const code of ['EACCES', 'ENOENT']) await assert.rejects(whileDisk('opendirSync', failing(code), () => takeInventory(root)), { code });
});

// WHY: an administrator reads every folder, so there the disk closes none.
test('a folder and a protected file that the system really keeps closed are gaps', { skip: process.getuid() === 0 }, async (t) => {
  const { root } = projectOf(t, { 'closed/hidden.txt': 'x', 'prices.csv': 'day,price' }, { isRepository: false });
  const before = await takeInventory(root);
  const [folder, file] = [join(root, 'closed'), join(root, 'prices.csv')];
  chmodSync(folder, 0o000);
  chmodSync(file, 0o000);
  try {
    const closed = await takeInventory(root);
    assert.deepEqual([closed.coverage.unreadable, Object.keys(closed.ordinary)], [['closed/', 'prices.csv'], ['closed']]);
    const { ordinary, protected: guarded } = compareInventories(before, closed);
    assert.deepEqual([ordinary.removed, ordinary.isWhole, guarded.changed, guarded.isWhole], [[], false, ['prices.csv'], false]);
  } finally {
    chmodSync(folder, 0o700);
  }
  // This folder still tells its names, but nothing about them, not even which of them are folders.
  fill(root, { 'names/inner/rows.csv': 'r', 'names/inner/plain': 'p' });
  const open = await takeInventory(root);
  chmodSync(join(root, 'names'), 0o400);
  try {
    const half = await takeInventory(root);
    const { ordinary, protected: guarded } = compareInventories(open, half);
    assert.deepEqual([half.coverage.unreadable, ordinary.removed, guarded.removed, guarded.verdict], [['names/inner', 'prices.csv'], [], [], 'unknown']);
  } finally {
    chmodSync(join(root, 'names'), 0o700);
  }
});

test('a name that is no text and a folder that lies too deep are gaps, and a limit is met exactly', async (t) => {
  const { root } = projectOf(t, { a: 'a' }, { isRepository: false });
  const odd = await whileListed((names) => [...names, Buffer.from([0x62, 0xff])], () => takeInventory(root));
  assert.deepEqual([odd.coverage.unreadable, Object.keys(odd.ordinary)], [['b\ufffd'], ['a']]);
  fill(root, { [`${'d/'.repeat(100)}last`]: 'l' });
  assert.deepEqual((await takeInventory(root)).coverage.unreadable, []);
  fill(root, { [`${'d/'.repeat(101)}last`]: 'l' });
  const deep = await takeInventory(root);
  assert.deepEqual([deep.coverage.unreadable, deep.coverage.seen], [['d/'.repeat(101)], 103]);
  assert.deepEqual((await Promise.all([102, 103].map((names) => takeInventory(root, { limits: { names } })))).map(({ coverage }) => [coverage.cut, coverage.seen]), [['names', 102], [null, 103]]);
});

test('a long look lets other work go on', async (t) => {
  const { root } = projectOf(t, { 'big.db': Buffer.alloc(200 * 1024 * 1024) }, { isRepository: false });
  const counter = turnsOf(t);
  await takeInventory(root);
  assert.ok(counter.turns > 2, `${counter.turns}`);
});

test('a report shortens every path, shows ten of them and counts all', () => {
  const OF_GIT = 'Of the inner data of git only the settings and hooks are looked at.';
  const unreadable = Array.from({ length: 12 }, (_, index) => `clients/miller-${index}/`);
  const report = reportOn({ seen: 5, unreadable, cut: 'names', byTimes: 0, git: 'inside' });
  assert.deepEqual([report.unreadable.count, new Set(report.unreadable.places).size, report.isWhole, report.cut], [12, 10, false, 'names']);
  assert.ok(!JSON.stringify(report).includes('miller'));
  assert.deepEqual(report.unknown, ['12 places could not be read, so nobody knows what is in them.', 'The project has more names than are looked at, so files beyond the limit are unknown, protected ones as well.', OF_GIT]);
  assert.deepEqual(reportOn({ seen: 5, unreadable: [], cut: null, byTimes: 0, git: 'inside' }), { isWhole: true, seen: 5, unreadable: { count: 0, places: [] }, cut: null, byTimes: 0, git: 'inside', unknown: [OF_GIT] });
});

test('the report says whose settings of git were not looked at', async (t) => {
  const { root } = projectOf(t, { a: 'a' });
  const said = async () => { const { git, isWhole, unknown } = reportOn((await takeInventory(root)).coverage); return [git, isWhole, unknown.length, /not (?:those of its submodules|looked at)/.test(unknown[0])]; };
  assert.deepEqual(await said(), ['inside', true, 1, false]);
  fill(root, { '.git/modules/sub/config': '[core]' });
  assert.deepEqual(await said(), ['with_submodules', true, 1, true]);
  // In a further worktree and in a submodule the project folder holds only a file that leads to the repository.
  rmSync(join(root, '.git'), { recursive: true });
  writeFileSync(join(root, '.git'), 'gitdir: ../main/.git/worktrees/one\n');
  assert.deepEqual(await said(), ['elsewhere', true, 1, true]);
});

const file = (path, sha256 = 's', executable = false) => ({ path, bytes: 1, sha256, executable, git: null });
const viewOf = (files, leftOut = []) => ({ digest: files.map(({ path, sha256 }) => path + sha256).join(), files, leftOut });
const SAW = viewOf([file('a'), file('b')], [{ path: 'shut/', reason: 'unreadable' }, { path: 'k.pem', reason: 'secret' }]);
const QUIET = Object.freeze({ verdict: 'unchanged', isWhole: true, added: [], removed: [], changed: [] });
const judged = (facts) => judge({ execution: 'succeeded', writes: { isObserved: true, paths: [] }, saw: SAW, now: SAW, guarded: QUIET, ...facts });

test('whether a result still fits depends on the covered files alone, and a new gap leaves it open', () => {
  const cases = [
    [SAW, 'current', []],
    [viewOf([file('a'), file('b')]), 'current', []],
    // A rule that hides something hides it on purpose, so it is no gap.
    [viewOf([file('a'), file('b')], [{ path: 'new.pem', reason: 'secret' }]), 'current', []],
    [viewOf([file('a'), file('b')], [{ path: 'other/', reason: 'unreadable' }]), 'unknown', []],
    [viewOf([file('a', 'other'), file('b')]), 'recheck', ['a']],
    [viewOf([file('a'), file('b', 's', true)]), 'recheck', ['b']],
    [viewOf([file('b'), file('c')], [{ path: 'other/', reason: 'unknown' }]), 'recheck', ['a', 'c']],
    [null, 'unknown', []],
    // Hidden is not changed, whatever hides it. Gone, or no file any more, is.
    ...['unreadable', 'unknown', 'closed', 'ignored', 'repository'].map((reason) => [viewOf([file('b')], [{ path: 'a', reason }]), 'unknown', []]),
    ...['missing', 'link', 'special'].map((reason) => [viewOf([file('b')], [{ path: 'a', reason }]), 'recheck', ['a']]),
    [viewOf([file('b', 'other')], [{ path: 'a', reason: 'closed' }]), 'recheck', ['b']],
  ];
  // Nobody looked, or nothing was seen that could change.
  assert.deepEqual([{ now: undefined }, { saw: null, now: undefined }, { saw: null, now: null }].map((facts) => judged(facts).applicability), [null, null, { state: 'current', version: null, stale: [] }]);
  // A folder hides everything in it, and nothing beside it.
  const inFolders = viewOf([file('src/deep/a'), file('src/deeper')]);
  assert.deepEqual(judged({ saw: inFolders, now: viewOf([], [{ path: 'src/deep/', reason: 'unreadable' }]) }).applicability.stale, ['src/deeper']);
  for (const [now, state, stale] of cases) assert.deepEqual(judged({ now }), { execution: 'succeeded', violations: { state: 'none', paths: [] }, applicability: { state, version: SAW.digest, stale }, acceptance: { state: 'open', reasons: [], doubts: [] } });
});

test('no judgment changes another one, a proven write rejects, and each doubt blocks with its reason', () => {
  const [WROTE, UNSEEN, CHANGED, PARTLY] = ['The run wrote outside of its right, so its result is rejected.', 'Nobody can tell whether the run wrote outside of its right.', 'A protected file changed, and nobody knows why. Nothing was rolled back.', 'The check of the protected files is incomplete, so a change of one of them could have gone unnoticed.'];
  const changed = { ...QUIET, verdict: 'changed', changed: ['app.db'] };
  // What is proven stands apart from what nobody can tell.
  const cases = [
    [{ isObserved: true, paths: ['x'] }, QUIET, 'proven', 'rejected', [WROTE], []],
    [{ isObserved: false, paths: ['x'] }, { ...changed, isWhole: false }, 'proven', 'rejected', [WROTE, CHANGED], [PARTLY]],
    [{ isObserved: false, paths: [] }, QUIET, 'unknown', 'blocked', [], [UNSEEN]],
    [{ isObserved: true, paths: [] }, changed, 'none', 'blocked', [CHANGED], []],
    [{ isObserved: true, paths: [] }, { ...QUIET, verdict: 'unknown', isWhole: false }, 'none', 'blocked', [], [PARTLY]],
    [{ isObserved: false, paths: [] }, { ...changed, isWhole: false }, 'unknown', 'blocked', [CHANGED], [UNSEEN, PARTLY]],
  ];
  for (const execution of ['succeeded', 'failed', 'cancelled', 'unknown']) {
    for (const now of [SAW, null, undefined, viewOf([])]) {
      const { applicability } = judged({ now });
      for (const [writes, guarded, violation, state, reasons, doubts] of cases) {
        assert.deepEqual(judged({ execution, writes, guarded, now }), { execution, violations: { state: violation, paths: writes.paths }, applicability, acceptance: { state, reasons, doubts } });
      }
    }
  }
});
