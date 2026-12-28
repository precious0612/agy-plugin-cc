// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a view holds one common state of a project that changes meanwhile, leads to nothing outside of it, and lets the component go on answering. */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, lstatSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { textDigest } from '../plugins/agy/scripts/lib/canonical.mjs';
import { takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { atFirst, failing } from './records-stage.mjs';
import { ALL, checkRefusal, filesBelow, fill, foldersBelow, foldersOf, git, pathsOf, projectOf, reasonsOf, rightsTo, turnsOf, whileDisk, whileListed } from './view-stage.mjs';

const BARE = { isRepository: false };
const isPlace = (path, place) => String(path).replaceAll('//', '/').replace(/\/$/, '') === place;

const block = (ms) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

const CHANGES = {
  grows: (root) => appendFileSync(join(root, 'b'), 'more'),
  shrinks: (root) => truncateSync(join(root, 'b'), 1),
  rewritten: (root) => writeFileSync(join(root, 'b'), 'BBBB'),
  vanishes: (root) => unlinkSync(join(root, 'b')),
  appears: (root) => writeFileSync(join(root, 'aa'), 'new'),
  'the one that is read': (root) => writeFileSync(join(root, 'a'), 'AAAA'),
  moved: (root) => renameSync(join(root, 'b'), join(root, 'c/b')),
  'a folder for a file': (root) => { unlinkSync(join(root, 'b')); fill(root, { 'b/x': 'x' }); },
  executable: (root) => chmodSync(join(root, 'b'), 0o755),
  linked: (root) => { unlinkSync(join(root, 'b')); symlinkSync('a', join(root, 'b')); },
  'a file for a folder': (root) => { rmSync(join(root, 'Old'), { recursive: true }); writeFileSync(join(root, 'Old'), 'file'); },
  'another folder': (root) => renameSync(join(root, 'Old'), join(root, 'new')),
  'another letter case': (root) => renameSync(join(root, 'Old'), join(root, 'old')),
  'a folder less': (root) => rmSync(join(root, 'Old'), { recursive: true }),
  'an inner folder less': (root) => rmSync(join(root, 'Old/deep'), { recursive: true }),
};

test('files that change, vanish, appear or are swapped while they are copied are taken again in one common state', async (t) => {
  // The files are taken in the order b, a, Old/y, Old/deep/x, c/d. The second one is about to be read, is being read, and the last one is about to be read or was just copied.
  const moments = [['openSync', 2], ['readSync', 3], ['openSync', 5], ['fchmodSync', 5]];
  // WHY: the systems list a folder in different orders, and a change must meet files that are copied already.
  const inOrder = (names) => names.sort((one, two) => Buffer.compare(two, one));
  for (const [name, change] of Object.entries(CHANGES)) {
    for (const [step, due] of moments) {
      const { root, target, env } = projectOf(t, { a: 'aaaa', b: 'bbbb', 'c/d': 'dddd', 'Old/deep/x': 'xxxx', 'Old/y': 'yyyy' }, BARE);
      let count = 0;
      const at = (call, path) => {
        if (step !== 'openSync' || String(path).startsWith(root)) count += 1;
        if (count === due) {
          count += 1;
          change(root);
        }
        return call();
      };
      const view = await whileListed(inOrder, () => whileDisk(step, at, () => takeView(root, ALL, { target, env })));
      const about = `${name}, ${step} ${due}`;
      assert.equal(view.ok, true, `${about}: ${view.reason}`);
      assert.ok(count > due, `${about}: the change came`);
      assert.deepEqual(pathsOf(view), filesBelow(root), `${about}: the project as it is now`);
      assert.deepEqual([filesBelow(target), foldersBelow(target)], [pathsOf(view), foldersOf(pathsOf(view))], `${about}: the copy`);
      for (const { path, sha256, executable } of view.manifest.files) {
        assert.deepEqual([sha256, textDigest(readFileSync(join(target, path))), executable], [textDigest(readFileSync(join(root, path))), sha256, (statSync(join(root, path)).mode & 0o100) !== 0], `${about}, ${path}`);
      }
    }
  }
});

test('a change is found by the times alone, also when it is over long ago or hides its time', async (t) => {
  const rewrites = {
    openly: (place) => writeFileSync(place, 'two'),
    'with the old time': (place, { atime, mtime }) => { writeFileSync(place, 'two'); utimesSync(place, atime, mtime); },
    'as another file': (place, { atime, mtime }) => { writeFileSync(`${place}.new`, 'two'); utimesSync(`${place}.new`, atime, mtime); renameSync(`${place}.new`, place); },
  };
  for (const [name, rewrite] of Object.entries(rewrites)) {
    const { root, target, env } = projectOf(t, { a: 'one', 'b/c': 'c' }, BARE);
    const later = atFirst((path) => isPlace(path, join(root, 'b/c')), (call) => {
      rewrite(join(root, 'a'), statSync(join(root, 'a')));
      block(80);
      return call();
    });
    const view = await whileDisk('openSync', later, () => takeView(root, ALL, { target, env }));
    assert.deepEqual([view.manifest.files[0].sha256, readFileSync(join(target, 'a'), 'utf8')], [textDigest('two'), 'two'], name);
  }
});

// Lets the disk note the times of one file in steps, with a clock that can run ahead or behind.
const coarseTimes = (place, stepNs, offsetNs) => (call, path, options) => {
  const stats = call();
  if (!options?.bigint || !isPlace(path, place)) return stats;
  const noted = (stats.ctimeNs / stepNs) * stepNs + offsetNs;
  return Object.assign(stats, { ctimeNs: noted, ctimeMs: noted / 1_000_000n, mtimeNs: noted });
};

test('two changes within one step of the clock of the disk are not missed, also when that clock is wrong', async (t) => {
  const [MS, S, HOUR] = [1_000_000n, 1_000_000_000n, 3_600_000_000_000n];
  // A usual disk notes some milliseconds, others only whole seconds.
  const clocks = [[40, 1n], [40, 1n - HOUR], [40, 1n + HOUR], [1000, -HOUR]];
  for (const [stepMs, offset] of clocks) {
    const { root, target, env } = projectOf(t, { 'b/c': 'c' }, BARE);
    const second = atFirst((path) => isPlace(path, join(root, 'b/c')), (call) => { writeFileSync(join(root, 'a'), 'two'); return call(); });
    // The first change comes at the start of a step, so without a rest the second one would fall into the same step.
    while (Date.now() % stepMs > 2);
    writeFileSync(join(root, 'a'), 'one');
    const times = coarseTimes(join(root, 'a'), stepMs === 1000 ? S : BigInt(stepMs) * MS, offset);
    const view = await whileDisk('lstatSync', times, () => whileDisk('openSync', second, () => takeView(root, ALL, { target, env })));
    assert.deepEqual([view.manifest.files[0].sha256, readFileSync(join(target, 'a'), 'utf8')], [textDigest('two'), 'two'], `${stepMs} ${offset}`);
  }
});

test('a project that never comes to rest gives no view, and the component goes on meanwhile', async (t) => {
  const { base, root, target, env } = projectOf(t, { a: 'a', b: 'b' }, BARE);
  const counter = turnsOf(t);
  let writes = 0;
  // Whichever file is read, the other one changes.
  const busy = (call, path) => {
    const other = { [join(root, 'a')]: 'b', [join(root, 'b')]: 'a' }[String(path)];
    if (other) writeFileSync(join(root, other), String((writes += 1) % 10));
    return call();
  };
  checkRefusal(await whileDisk('openSync', busy, () => takeView(root, ALL, { target, env })), base, 'source_unsettled', /did not come to rest/);
  assert.ok(writes >= 2 && counter.turns > 5, `${writes} writes, ${counter.turns} turns`);
  assert.deepEqual([filesBelow(target), foldersBelow(target)], [[], []], 'what was copied until then is gone again');
});

test('a part of the project that vanishes under a look does not end the work', async (t) => {
  for (const [step, gone] of [['lstatSync', 'b'], ['opendirSync', 'c']]) {
    const { root, target, env } = projectOf(t, { a: 'a', b: 'b', 'c/d': 'd' }, BARE);
    const vanish = atFirst((path) => isPlace(path, join(root, gone)), (call) => { rmSync(join(root, gone), { recursive: true }); return call(); });
    const view = await whileDisk(step, vanish, () => takeView(root, ALL, { target, env }));
    assert.deepEqual([view.ok, pathsOf(view), filesBelow(target)], [true, filesBelow(root), filesBelow(root)], step);
  }
  // A repository that vanishes after it was seen and before git is asked, and a named folder of which git is asked.
  for (const [rights, seen, gone] of [[ALL, 'dep/.git', 'dep'], [rightsTo('a', 'src/deep/'), 'src/deep', 'src']]) {
    const { root, env } = projectOf(t, { a: 'a', 'dep/x': 'x', 'src/deep/y': 'y' });
    git(join(root, 'dep'), ['init', '-q'], env);
    const step = rights === ALL ? 'existsSync' : 'opendirSync';
    const vanish = atFirst((path) => isPlace(path, join(root, seen)), (call) => { const answer = call(); rmSync(join(root, gone), { recursive: true }); return answer; });
    const view = await whileDisk(step, vanish, () => takeView(root, rights, { target: null, env }));
    assert.deepEqual(pathsOf(view), rights === ALL ? ['a', 'src/deep/y'] : ['a'], gone);
  }
});

test('a named file that appears meanwhile is in the view and not missing', async (t) => {
  const { root, env } = projectOf(t, { a: 'a' }, BARE);
  const appear = atFirst((path) => isPlace(path, join(root, 'a')), (call) => { writeFileSync(join(root, 'late'), 'l'); return call(); });
  const view = await whileDisk('openSync', appear, () => takeView(root, rightsTo('a', 'late', 'never'), { target: null, env }));
  assert.deepEqual([pathsOf(view), reasonsOf(view)], [['a', 'late'], { never: 'missing' }]);
});

test('when a copy of an older state cannot be removed, there is no view', async (t) => {
  const { base, root, target, env } = projectOf(t, { a: 'a', 'b/c': 'c' }, BARE);
  const change = atFirst((path) => isPlace(path, join(root, 'b/c')), (call) => { writeFileSync(join(root, 'a'), 'new'); return call(); });
  checkRefusal(await whileDisk('openSync', change, () => whileDisk('unlinkSync', failing('EIO'), () => takeView(root, ALL, { target, env }))), base, 'view_unavailable', /\(EIO\)/);
});

test('a folder that is swapped for a link leads to no file outside', async (t) => {
  const outside = (base) => fill(join(base, 'outside'), { a: 'evil' });
  const swap = (base, root) => { renameSync(join(root, 'src'), join(base, 'moved')); symlinkSync(join(base, 'outside'), join(root, 'src')); };
  const swapBack = (base, root) => { unlinkSync(join(root, 'src')); renameSync(join(base, 'moved'), join(root, 'src')); };

  // For good, when the file is about to be read: with the whole workspace the link is named, with a right to the folder the task is refused.
  for (const rights of [ALL, rightsTo('src/')]) {
    const { base, root, target, env } = projectOf(t, { 'src/a': 'mine' }, BARE);
    outside(base);
    const once = atFirst((path) => isPlace(path, join(root, 'src/a')), (call) => { swap(base, root); return call(); });
    const view = await whileDisk('openSync', once, () => takeView(root, rights, { target, env }));
    if (rights === ALL) assert.deepEqual([pathsOf(view), reasonsOf(view)], [[], { src: 'link' }]);
    else checkRefusal(view, base, 'view_unavailable', /^Entry 1 of the right to read leads through a link\.$/);
    assert.deepEqual(filesBelow(target), []);
  }

  // Only while the file is opened.
  const short = projectOf(t, { 'src/a': 'mine' }, BARE);
  outside(short.base);
  const during = atFirst((path) => isPlace(path, join(short.root, 'src/a')), (call) => {
    swap(short.base, short.root);
    try {
      return call();
    } finally {
      swapBack(short.base, short.root);
    }
  });
  const view = await whileDisk('openSync', during, () => takeView(short.root, ALL, { target: short.target, env: short.env }));
  assert.deepEqual([pathsOf(view), readFileSync(join(short.target, 'src/a'), 'utf8')], [['src/a'], 'mine']);
});

test('a folder that is a link whenever its content is examined never gives a file from outside', async (t) => {
  const { base, root, target, env } = projectOf(t, { 'src/a': 'mine' }, BARE);
  fill(join(base, 'outside'), { a: 'evil' });
  const isLinked = () => lstatSync(join(root, 'src')).isSymbolicLink();
  const deceive = (call, path) => {
    if (isPlace(path, root) && isLinked()) {
      unlinkSync(join(root, 'src'));
      renameSync(join(base, 'moved'), join(root, 'src'));
    } else if (isPlace(path, join(root, 'src')) && !isLinked()) {
      renameSync(join(root, 'src'), join(base, 'moved'));
      symlinkSync(join(base, 'outside'), join(root, 'src'));
    }
    return call();
  };
  checkRefusal(await whileDisk('opendirSync', deceive, () => takeView(root, ALL, { target, env })), base, 'source_unsettled', /did not come to rest/);
  assert.deepEqual(filesBelow(target), []);
});

test('the component goes on answering while it lists, examines and copies, also within one large file', async (t) => {
  const counter = turnsOf(t);
  // Each call that fits takes 10 ms, as on a slow disk. Gives the most of them without a turn for other work in between.
  const mostInOnePiece = async (step, fits, act) => {
    let [turns, calls, most] = [counter.turns, 0, 0];
    const slow = (call, path) => {
      if (!fits(path)) return call();
      calls = counter.turns === turns ? calls + 1 : 1;
      turns = counter.turns;
      most = Math.max(most, calls);
      block(10);
      return call();
    };
    assert.equal((await whileDisk(step, slow, act)).ok, true, step);
    return most;
  };
  const many = projectOf(t, Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`f${index}`, 'f'])), BARE);
  const large = projectOf(t, { large: Buffer.alloc(30 * 1024 * 1024) }, BARE);
  const view = ({ root, target, env }) => () => takeView(root, ALL, { target, env });
  const pieces = {
    // 60 files, 60 entries and 31 parts of one file: without a pause all of them come in one piece.
    'opens files': await mostInOnePiece('openSync', (path) => String(path).startsWith(many.root), view(many)),
    'examines entries': await mostInOnePiece('lstatSync', (path) => Buffer.isBuffer(path), () => takeView(many.root, ALL, { target: null, env: many.env })),
    'reads one file': await mostInOnePiece('readSync', () => true, view(large)),
  };
  const crowded = projectOf(t, { link: { link: 'x' } }, BARE);
  const slowly = (names) => Object.assign(names, { values: function* () { for (let count = 0; count < 60; count += 1) { block(10); yield names[0]; } } });
  const before = counter.turns;
  assert.equal((await whileListed(slowly, () => takeView(crowded.root, ALL, { target: null, env: crowded.env }))).ok, true);
  assert.ok(counter.turns - before >= 10, `lists: ${counter.turns - before} turns`);
  for (const [name, calls] of Object.entries(pieces)) assert.ok(calls >= 1 && calls <= 5, `${name}: ${calls} calls`);
});

test('a pipe that takes the place of a file is not waited for', (t) => {
  const { base, root } = projectOf(t, { a: 'a' }, BARE);
  // WHY: a component that waited for the pipe would never end, so it gets a program and a time limit of its own.
  const program = `
    import { execFileSync } from 'node:child_process';
    import { lstatSync, unlinkSync } from 'node:fs';
    const { chunksOf } = await import(process.argv[1]);
    const place = process.argv[2];
    const stats = lstatSync(place, { bigint: true });
    unlinkSync(place);
    execFileSync('mkfifo', [place]);
    try { for (const chunk of chunksOf(place, stats)) console.log(chunk.length); } catch (error) { console.log(error.code); }`;
  const { stdout, signal } = spawnSync(process.execPath, ['--input-type=module', '-e', program, new URL('../plugins/agy/scripts/lib/read-whole.mjs', import.meta.url).href, join(root, 'a')], { cwd: base, encoding: 'utf8', timeout: 20_000 });
  assert.deepEqual([stdout.trim(), signal], ['ECHANGED', null]);
});

test('a view makes nothing durable, because it can be taken again', async (t) => {
  const { root, target, env } = projectOf(t, { a: 'a' }, BARE);
  assert.equal((await whileDisk('fsyncSync', failing('EIO'), () => takeView(root, ALL, { target, env }))).ok, true);
});

test('while git hangs the component goes on, and there is no view at the end', async (t) => {
  const { base, root, env } = projectOf(t, { a: 'a', 'sub/b': 'b' });
  execFileSync('mkfifo', [join(root, 'sub/.gitignore')]);
  const counter = turnsOf(t);
  // Much longer than a busy machine needs to start the programs, which allows no turn.
  checkRefusal(await takeView(root, ALL, { target: null, env, limits: { gitMs: 2500 } }), base, 'view_unavailable', /^Git does not say/);
  assert.ok(counter.turns > 20, `${counter.turns} turns`);
});
