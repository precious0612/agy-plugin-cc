// SPDX-License-Identifier: Apache-2.0
/** @file Checks the import of a sealed set: the same result as in the copy, nothing written when something has moved, a true report after every interruption, and never a loss of somebody else's work. */

import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { textDigest } from '../plugins/agy/scripts/lib/canonical.mjs';
import { importChanges } from '../plugins/agy/scripts/lib/import-changes.mjs';
import { seeded } from './generators.mjs';
import { emptyFile, runIn, stateBelow } from './import-stage.mjs';
import { failing } from './records-stage.mjs';
import { everythingIn, fill, foldersBelow, foldersOf, git, whileDisk } from './view-stage.mjs';

const pick = (random, list) => list[Math.floor(random() * list.length)];

// A run that adds, changes, deletes, renames and marks files, and turns a file into a folder.
const randomWork = (random) => (copy) => {
  const files = () => Object.keys(stateBelow(copy));
  const isFree = (folder) => !files().some((path) => folder.startsWith(`${path}/`));
  const steps = {
    add: () => fill(copy, { [`${pick(random, ['', 'a/', 'a/b/', 'new/deep/'].filter(isFree))}n${Math.floor(random() * 1e6)}`]: `new ${random()}` }),
    change: () => writeFileSync(join(copy, pick(random, files())), `changed ${random()}`),
    grow: () => appendFileSync(join(copy, pick(random, files())), 'x'.repeat(2_000_000)),
    remove: () => unlinkSync(join(copy, pick(random, files()))),
    mark: () => chmodSync(join(copy, pick(random, files())), pick(random, [0o600, 0o700])),
    rename: () => renameSync(join(copy, pick(random, files())), join(copy, `r${Math.floor(random() * 1e6)}`)),
    unfold: () => { const path = pick(random, files()); unlinkSync(join(copy, path)); fill(copy, { [`${path}/inside`]: 'i', [`${path}/deep/inside`]: 'd' }); },
    fold: () => {
      const place = join(copy, pick(random, ['a', 'a/b', 'd', 'd/e']));
      if (!statSync(dirname(place), { throwIfNoEntry: false })?.isDirectory()) return;
      rmSync(place, { recursive: true, force: true });
      writeFileSync(place, 'folded');
    },
  };
  for (let count = 0; count < 6; count += 1) if (files().length > 0) steps[pick(random, ['add', 'add', 'change', 'change', 'grow', 'remove', 'mark', 'rename', 'unfold', 'fold'])]();
};

const TREE = Object.freeze({ one: '1', two: '2', 'a/three': '3', 'a/b/four': '4', 'a/b/five': '5', 'c/six': { run: '6' }, 'c/.env': 'TOKEN=1', 'd/e/seven': '7', empty: '' });

test('after an import the project holds what the copy holds, a second one changes nothing, and the way back leads to the start', async (t) => {
  const random = seeded(355);
  const met = { written: 0, deleted: 0 };
  for (let index = 0; index < 40; index += 1) {
    const { base, root, copy, sealed, bring } = await runIn(t, TREE, randomWork(random));
    assert.deepEqual([sealed.ok, sealed.problems], [true, []], `${index}`);
    const start = stateBelow(root);
    const report = await bring();
    assert.equal(report.ok, true, `${index}: ${report.reason}`);
    assert.deepEqual(stateBelow(root), { ...stateBelow(copy), 'c/.env': '- TOKEN=1' }, `${index}: the result`);
    assert.deepEqual(foldersBelow(root), foldersOf(Object.keys(stateBelow(root))), `${index}: no empty folder and nothing staged is left`);
    assert.deepEqual([report.written, report.already, report.open, report.unsure, report.left], [sealed.changes.map(({ path }) => path), [], [], [], null]);
    met.written += report.written.length;
    met.deleted += sealed.changes.filter(({ after }) => after === null).length;

    const settled = everythingIn(root);
    const again = await bring('second');
    assert.deepEqual([again.ok, again.written, again.already, again.recovery], [true, [], report.written, null]);
    assert.deepEqual([everythingIn(root), readFileSync(join(base, 'second'), 'utf8')], [settled, ''], `${index}: a second import`);

    if (report.recovery === null) continue;
    const back = await bring('third', { place: join(base, 'recovery'), digest: report.recovery });
    assert.equal(back.ok, true, `${index}: ${back.reason}`);
    assert.deepEqual(stateBelow(root), start, `${index}: the way back`);
  }
  assert.ok(met.written > 100 && met.deleted > 20, JSON.stringify(met));
});

const WORK = (copy) => {
  writeFileSync(join(copy, 'one'), 'changed');
  unlinkSync(join(copy, 'two'));
  fill(copy, { 'a/new': 'new', 'fresh/deep/file': 'fresh' });
  chmodSync(join(copy, 'a/three'), 0o700);
};
const TREE_STATE = Object.freeze({ one: '- 1', two: '- 2', 'a/three': '- 3', 'a/b/four': '- 4', 'a/b/five': '- 5', 'c/six': 'x 6', 'c/.env': '- TOKEN=1', 'd/e/seven': '- 7', empty: '- ' });

test('when one changed path has moved, nothing at all is written', async (t) => {
  const users = {
    'one changed': [(root) => writeFileSync(join(root, 'one'), 'mine'), ['one']],
    'one deleted': [(root) => unlinkSync(join(root, 'one')), ['one']],
    'two changed': [(root) => writeFileSync(join(root, 'two'), 'mine'), ['two']],
    'three marked and changed': [(root) => { chmodSync(join(root, 'a/three'), 0o700); writeFileSync(join(root, 'a/three'), 'mine'); }, ['a/three']],
    'new made': [(root) => writeFileSync(join(root, 'a/new'), 'mine'), ['a/new']],
    'new is a folder': [(root) => mkdirSync(join(root, 'a/new')), ['a/new']],
    'one is a link': [(root) => { renameSync(join(root, 'one'), join(root, 'kept')); symlinkSync('kept', join(root, 'one')); }, ['one']],
    'a file in the way': [(root) => writeFileSync(join(root, 'fresh'), 'mine'), ['fresh/deep/file']],
    'a link in the way': [(root) => { renameSync(join(root, 'a'), join(dirname(root), 'elsewhere')); symlinkSync('../elsewhere', join(root, 'a')); }, ['a/new', 'a/three']],
    'several': [(root) => { writeFileSync(join(root, 'one'), 'mine'); writeFileSync(join(root, 'two'), 'mine'); }, ['one', 'two']],
  };
  for (const [name, [act, moved]] of Object.entries(users)) {
    const { base, root, bring } = await runIn(t, TREE, WORK);
    act(root);
    const before = everythingIn(base).filter((line) => !line.startsWith('recovery'));
    const refused = await bring();
    assert.deepEqual([refused.ok, refused.code, refused.moved], [false, 'project_moved', moved], name);
    assert.match(refused.reason, /Nothing was written\.$/);
    assert.deepEqual(everythingIn(base).filter((line) => !line.startsWith('recovery')), before, name);
    assert.equal(readFileSync(join(base, 'recovery'), 'utf8'), '');
  }
  // A folder that a file shall replace holds something of the user, so it would not go.
  for (const mine of [(root) => writeFileSync(join(root, 'a/b/mine'), 'm'), (root) => mkdirSync(join(root, 'a/mine'))]) {
    const { root, bring } = await runIn(t, TREE, (copy) => { rmSync(join(copy, 'a'), { recursive: true }); writeFileSync(join(copy, 'a'), 'file'); });
    mine(root);
    const before = everythingIn(root);
    const refused = await bring();
    assert.deepEqual([refused.code, refused.moved, everythingIn(root)], ['project_moved', ['a'], before]);
  }
  // What the user did in the same way already is no obstacle, and other files do not matter.
  const { root, copy, bring } = await runIn(t, TREE, WORK);
  writeFileSync(join(root, 'one'), 'changed');
  unlinkSync(join(root, 'two'));
  writeFileSync(join(root, 'empty'), 'mine');
  const report = await bring();
  assert.deepEqual([report.ok, report.written, report.already], [true, ['a/new', 'a/three', 'fresh/deep/file'], ['one', 'two']]);
  assert.deepEqual(stateBelow(root), { ...stateBelow(copy), 'c/.env': '- TOKEN=1', empty: '- mine' });
});

const withoutStaged = (state) => Object.fromEntries(Object.entries(state).filter(([path]) => !path.startsWith('.agy-import-')));

// Compares the report with what really lies in the project: each changed path is as before, as after, or named as unsure.
const checkReport = (report, { root, start, goal, paths }, about) => {
  const now = stateBelow(root);
  const lists = Object.fromEntries(['written', 'open', 'unsure', 'already'].map((name) => [name, report[name] ?? []]));
  assert.deepEqual(Object.values(lists).flat().sort(), paths, `${about}: each path once`);
  for (const path of [...lists.written, ...lists.already]) assert.equal(now[path], goal[path], `${about}: ${path} is in place`);
  for (const path of lists.open) assert.equal(now[path], start[path], `${about}: ${path} is as before`);
  const others = (state) => Object.fromEntries(Object.entries(withoutStaged(state)).filter(([path]) => !paths.includes(path)));
  assert.deepEqual(others(now), others(start), `${about}: nothing else has changed`);
};

// Plays an import on a disk on which some calls fail, and checks the report. Gives null when no call failed.
const brokenImport = async (t, work, steps, isBroken, about) => {
  const { base, root, copy, sealed, bring } = await runIn(t, TREE, work);
  const facts = { root, start: stateBelow(root), goal: stateBelow(copy), paths: sealed.changes.map(({ path }) => path) };
  const recovery = emptyFile(base, 'recovery');
  let [calls, failed] = [0, 0];
  const breaking = (call) => {
    calls += 1;
    if (!isBroken(calls)) return call();
    failed += 1;
    return failing('EIO')();
  };
  const report = await steps.reduce((act, step) => () => whileDisk(step, breaking, act), () => bring())();
  if (failed === 0) return null;
  if (report.written === undefined) assert.deepEqual([report.ok, report.code, withoutStaged(stateBelow(root))], [false, 'import_unsupported', facts.start], about);
  else checkReport(report, facts, about);
  if (!report.ok && report.written) assert.equal(report.code, 'import_stopped', about);
  assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('.agy-import-')), report.left ? [report.left] : [], `${about}: what is left is named`);
  const goBack = async () => {
    if (!report.recovery) return;
    const back = await importChanges(root, { place: recovery, digest: report.recovery }, { recovery: emptyFile(base, 'back'), only: report.own });
    assert.equal(back.ok, true, `${about}: ${back.reason} ${back.moved}`);
    assert.deepEqual(withoutStaged(stateBelow(root)), facts.start, `${about}: taken back`);
  };
  const finish = async () => {
    const rest = await bring('rest');
    assert.equal(rest.ok, true, `${about}: ${rest.reason} ${rest.moved}`);
    checkReport(rest, facts, `${about}, finished`);
    assert.deepEqual(withoutStaged(stateBelow(root)), { ...facts.goal, 'c/.env': '- TOKEN=1' }, `${about}: finished`);
  };
  return { report, goBack, finish };
};

test('at whichever step the disk fails, the report is true, nothing is lost, and the import can be finished or taken back', async (t) => {
  const steps = ['openSync', 'writeFileSync', 'fsyncSync', 'fchmodSync', 'mkdirSync', 'linkSync', 'renameSync', 'unlinkSync', 'rmdirSync', 'closeSync'];
  const met = { stopped: 0, refused: 0, done: 0 };
  const endOf = ({ ok, written }) => {
    if (ok) return 'done';
    return written ? 'stopped' : 'refused';
  };
  for (const step of steps) {
    for (let fault = 1; ; fault += 1) {
      const about = `${step} ${fault}`;
      const broken = await brokenImport(t, WORK, [step], (call) => call === fault, about);
      if (broken === null) break;
      met[endOf(broken.report)] += 1;
      await broken.goBack();
      await broken.finish();
    }
  }
  assert.ok(met.stopped >= 5 && met.refused >= 10, JSON.stringify(met));
});

// A file becomes a folder, two folders become files, and a file is renamed inside its folder.
const EXCHANGE = (copy) => {
  unlinkSync(join(copy, 'one'));
  fill(copy, { 'one/inside': 'i', 'one/deep/inside': 'd' });
  for (const folder of ['d', 'a/b']) {
    rmSync(join(copy, folder), { recursive: true });
    writeFileSync(join(copy, folder), 'now a file');
  }
  renameSync(join(copy, 'a/three'), join(copy, 'a/drei'));
};

test('an exchange of files and folders that breaks off can be finished and taken back as well', async (t) => {
  const steps = ['mkdirSync', 'linkSync', 'renameSync', 'unlinkSync', 'rmdirSync'];
  const met = { stopped: 0 };
  // Once, and for good from that call on, as when the program is killed.
  const kinds = { once: (fault) => (call) => call === fault, 'for good': (fault) => (call) => call >= fault };
  for (const [kind, isBroken] of Object.entries(kinds)) {
    for (const next of ['goBack', 'finish']) {
      for (let fault = 1; ; fault += 1) {
        const broken = await brokenImport(t, EXCHANGE, steps, isBroken(fault), `${kind} ${fault}, ${next}`);
        if (broken === null) break;
        met.stopped += broken.report.code === 'import_stopped' ? 1 : 0;
        await broken[next]();
      }
    }
  }
  assert.ok(met.stopped >= 20, JSON.stringify(met));
});

test('a save during the last look at a large file is never lost, in place or as another file', async (t) => {
  const large = 'x'.repeat(8 * 1024 * 1024);
  const saves = {
    'in place, same size': (place) => { const fd = openSync(place, 'r+'); writeSync(fd, 'MINE', 0); closeSync(fd); },
    'as another file': (place) => { writeFileSync(`${place}~`, 'mine'); renameSync(`${place}~`, place); },
  };
  for (const [name, save] of Object.entries(saves)) {
    for (const work of [(copy) => writeFileSync(join(copy, 'large'), 'of the run'), (copy) => unlinkSync(join(copy, 'large'))]) {
      const { root, bring } = await runIn(t, { ...TREE, large }, work);
      const place = join(root, 'large');
      // The third opening of the file is the last look. The save comes after a part of it was read.
      let [opened, parts] = [0, 0];
      const counting = (call, path) => { opened += String(path) === place ? 1 : 0; return call(); };
      const saving = (call) => { const answer = call(); if (opened === 3 && (parts += 1) === 3) save(place); return answer; };
      const report = await whileDisk('openSync', counting, () => whileDisk('readSync', saving, () => bring()));
      assert.deepEqual([report.ok, report.code, report.written, report.unsure], [false, 'import_stopped', [], ['large']], name);
      assert.match(readFileSync(place, 'latin1').slice(0, 4), /mine/i, name);
    }
  }
});

test('a save after the last look, and a folder that becomes a link at the last moment, stop the import', async (t) => {
  // Each time a file is about to be put in place, the component asks for its real place once more.
  const atTheLastMoment = async (path, count, act) => {
    const project = await runIn(t, TREE, WORK);
    const { root, bring } = project;
    const original = realpathSync.native;
    let calls = 0;
    const mock = t.mock.method(realpathSync, 'native', (place, ...rest) => {
      if (String(place) === join(root, path) && (calls += 1) === count) act(project);
      return original(place, ...rest);
    });
    const report = await bring().finally(() => mock.mock.restore());
    assert.ok(calls >= count, `${path}: ${calls} calls`);
    return { ...project, report };
  };
  for (const path of ['one', 'two']) {
    const { root, report } = await atTheLastMoment(path, 3, (project) => writeFileSync(join(project.root, path), 'mine'));
    assert.deepEqual([report.ok, report.unsure, report.own.includes(path), readFileSync(join(root, path), 'utf8')], [false, [path], false, 'mine'], path);
  }
  const { base, root, bring } = await runIn(t, TREE, (copy) => fill(copy, { 'a/new': 'new' }));
  fill(join(base, 'outside'), { theirs: 't' });
  const exchange = (call, place) => {
    if (String(place) === join(root, 'a')) { renameSync(join(root, 'a'), join(base, 'moved')); symlinkSync(join(base, 'outside'), join(root, 'a')); }
    return call();
  };
  const report = await whileDisk('mkdirSync', exchange, () => bring());
  assert.deepEqual([report.ok, report.code, readdirSync(join(base, 'outside'))], [false, 'import_stopped', ['theirs']]);
});

test('a private folder stays private when its last file is renamed in it', async (t) => {
  const { root, bring } = await runIn(t, { ...TREE, 'private/a': 'a' }, (copy) => renameSync(join(copy, 'private/a'), join(copy, 'private/b')));
  chmodSync(join(root, 'private'), 0o700);
  assert.equal((await bring()).ok, true);
  assert.deepEqual([statSync(join(root, 'private')).mode & 0o777, readdirSync(join(root, 'private'))], [0o700, ['b']]);
});

test('a change that the user made in the same way meanwhile is theirs: it is not reported as written, and the way back leaves it', async (t) => {
  for (const [breaks, isWhole] of [[true, false], [false, true]]) {
    const { base, root, bring } = await runIn(t, TREE, WORK);
    const recovery = emptyFile(base, 'recovery');
    const at = (call) => {
      if (!existsSync(join(root, 'a/new'))) writeFileSync(join(root, 'a/new'), 'new');
      return call();
    };
    const act = () => whileDisk('unlinkSync', at, () => bring());
    const report = breaks ? await whileDisk('renameSync', failing('EIO'), act) : await act();
    assert.deepEqual([report.ok, report.already, report.written.includes('a/new')], [isWhole, ['a/new'], false]);
    const back = await importChanges(root, { place: recovery, digest: report.recovery }, { recovery: emptyFile(base, 'back'), only: report.own });
    assert.deepEqual([back.ok, stateBelow(root)], [true, { ...TREE_STATE, 'a/new': '- new' }]);
  }
});

test('work of the user during an import stays, and the import stops there', async (t) => {
  // Each time a file is put in place, the user works on another one.
  const cases = [
    ['unlinkSync', 'two', (root) => writeFileSync(join(root, 'one'), 'mine'), 'one', '- mine'],
    ['renameSync', 'one', (root) => writeFileSync(join(root, 'one'), 'mine'), 'one', null],
    ['linkSync', 'a/new', (root) => writeFileSync(join(root, 'a/new'), 'mine'), 'a/new', '- mine'],
    ['linkSync', 'a/new', (root) => writeFileSync(join(root, 'a/three'), 'mine'), 'a/three', '- mine'],
  ];
  for (const [step, path, act, touched, kept] of cases) {
    const { root, copy, bring } = await runIn(t, TREE, WORK);
    const [start, goal] = [stateBelow(root), stateBelow(copy)];
    let isDone = false;
    const at = (call, ...places) => {
      if (!isDone && places.some((place) => String(place) === join(root, path))) {
        isDone = true;
        act(root);
      }
      return call();
    };
    const report = await whileDisk(step, at, () => bring());
    assert.equal(isDone, true, `${step} ${path}`);
    // Between the last look at a file and its replacement lies one call of the system; that is the only gap.
    if (kept === null) continue;
    assert.deepEqual([report.ok, report.code, report.unsure, stateBelow(root)[touched]], [false, 'import_stopped', [touched], kept], `${step} ${path}`);
    assert.equal(report.left, null);
    for (const written of report.written) assert.equal(stateBelow(root)[written], goal[written]);
    for (const open of report.open) assert.equal(stateBelow(root)[open], start[open]);
  }
});

test('a set that is not the approved one is refused before anything is written', async (t) => {
  const { base, root, set, sealed } = await runIn(t, TREE, WORK);
  const [original, before] = [readFileSync(set.place), everythingIn(root)];
  const headBytes = original.indexOf(0x0a);
  const flip = (at) => Buffer.from(original.map((byte, index) => (index === at ? byte ^ 1 : byte)));
  const other = (bytes, digest = set.digest) => importChanges(root, { place: (writeFileSync(join(base, 'other'), bytes), join(base, 'other')), digest }, { recovery: emptyFile(base, 'recovery') });
  const altered = { head: flip(10), 'last byte of the head': flip(headBytes - 1), content: flip(headBytes + 2), 'last byte': flip(original.length - 1), 'cut in the content': original.subarray(0, -1), 'cut in the head': original.subarray(0, 20), empty: Buffer.alloc(0) };
  for (const [name, bytes] of Object.entries(altered)) assert.equal((await other(bytes)).code, 'changeset_altered', name);
  // A file without any end of a line is given up at a limit and never read as a whole.
  writeFileSync(join(base, 'endless'), '');
  truncateSync(join(base, 'endless'), 5 * 1024 ** 3);
  assert.equal((await importChanges(root, { place: join(base, 'endless'), digest: set.digest }, { recovery: emptyFile(base, 'recovery') })).code, 'changeset_altered');
  assert.equal((await other(original, 'a'.repeat(64))).code, 'changeset_altered');
  // A form of the file that this version does not know, with the right digest.
  const later = original.subarray(0, headBytes).toString().replace('"version":1', '"version":2');
  assert.equal((await other(Buffer.concat([Buffer.from(later), original.subarray(headBytes)]), textDigest(later))).code, 'changeset_altered');
  assert.deepEqual(everythingIn(root), before);
  assert.equal(sealed.digest, set.digest);
  assert.equal((await other(original)).ok, true);
});

test('what cannot be put in place safely is refused before anything is written, with its reason', async (t) => {
  const refusalOf = async ({ base, root, bring }, prepare = () => {}, wrap = (act) => act()) => {
    prepare(root);
    emptyFile(base, 'recovery');
    const before = everythingIn(root);
    const refused = await wrap(() => bring());
    assert.deepEqual([refused.ok, everythingIn(root)], [false, before], refused.reason);
    assert.ok(!refused.reason.includes(root));
    return [refused.code, refused.reason];
  };
  const usual = () => runIn(t, TREE, WORK);
  assert.deepEqual(await refusalOf(await runIn(t, TREE, (copy) => { unlinkSync(join(copy, 'one')); writeFileSync(join(copy, 'ONE'), '1'); })), ['import_unsupported', 'Two changed files have names that differ only in letter case or accents. Nothing was written.']);
  const isRepository = (root) => git(join(root, 'a'), ['init', '-q'], { PATH: process.env.PATH, HOME: root });
  assert.deepEqual(await refusalOf(await usual(), isRepository), ['import_unsupported', 'A changed file lies in a submodule or in a separate repository.']);
  const project = await usual();
  const farAway = (call, path) => { const stats = call(); return String(path) === join(project.root, 'a') ? Object.assign(stats, { dev: stats.dev + 1n }) : stats; };
  assert.deepEqual(await refusalOf(project, () => {}, (act) => whileDisk('lstatSync', farAway, act)), ['import_unsupported', 'A changed file lies on another disk than the project.']);
  assert.deepEqual(await refusalOf(await usual(), () => {}, (act) => whileDisk('linkSync', failing('EPERM'), act)), ['import_unsupported', 'A file cannot be read or prepared (EPERM). Nothing was written.']);
  assert.deepEqual(await refusalOf(await usual(), () => {}, (act) => whileDisk('writeFileSync', failing('ENOSPC'), act)), ['import_unsupported', 'A file cannot be read or prepared (ENOSPC). Nothing was written.']);
  const closed = await usual();
  const denied = (call, path) => (String(path) === join(closed.root, 'one') ? failing('EACCES')() : call());
  assert.deepEqual(await refusalOf(closed, () => {}, (act) => whileDisk('lstatSync', denied, act)), ['import_unsupported', 'A file cannot be read or prepared (EACCES). Nothing was written.']);
  const gone = await usual();
  rmSync(gone.root, { recursive: true });
  assert.deepEqual([(await gone.bring()).code, existsSync(gone.root)], ['import_unsupported', false]);
});

test('a file keeps who may read it, and a new one gets the usual rights', async (t) => {
  const { root, bring } = await runIn(t, { ...TREE, tool: { run: 't' } }, (copy) => {
    WORK(copy);
    chmodSync(join(copy, 'tool'), 0o600);
    fill(copy, { 'new-tool': { run: 'n' } });
  });
  chmodSync(join(root, 'one'), 0o640);
  chmodSync(join(root, 'a/three'), 0o644);
  chmodSync(join(root, 'tool'), 0o755);
  assert.equal((await bring()).ok, true);
  const mask = 0o777 & ~process.umask();
  const modes = ['one', 'a/three', 'tool', 'a/new', 'new-tool'].map((path) => (statSync(join(root, path)).mode & 0o777).toString(8));
  assert.deepEqual(modes, ['640', '755', '644', (0o666 & mask).toString(8), (0o777 & mask).toString(8)]);
});

test('a program that everyone cannot run yet keeps exactly its rights, and a name in another letter case is no longer the same file', async (t) => {
  const { root, bring } = await runIn(t, { ...TREE, tool: { run: 't' } }, (copy) => writeFileSync(join(copy, 'tool'), 'better'));
  chmodSync(join(root, 'tool'), 0o744);
  assert.equal((await bring()).ok, true);
  assert.equal(statSync(join(root, 'tool')).mode & 0o777, 0o744);
  const renamed = await runIn(t, TREE, WORK);
  renameSync(join(renamed.root, 'one'), join(renamed.root, 'ONE'));
  assert.deepEqual((await renamed.bring()).moved, ['one']);
});

test('the project folder itself stays, also when nothing is left in it', async (t) => {
  const { root, bring } = await runIn(t, { 'deep/only': 'o' }, (copy) => unlinkSync(join(copy, 'deep/only')));
  assert.equal((await bring()).ok, true);
  assert.deepEqual(readdirSync(root), []);
});

test('everything that a way back needs outlasts a loss of power before the first change, and every file is closed again', async (t) => {
  const { root, sealed, bring } = await runIn(t, TREE, WORK);
  const [open, log] = [new Set(), []];
  const noting = (name) => (call, ...places) => { if (places.some((place) => String(place).startsWith(root) && !String(place).includes('.agy-import-'))) log.push(name); return call(); };
  const watched = {
    openSync: (call) => { const fd = call(); open.add(fd); return fd; }, closeSync: (call, fd) => { open.delete(fd); return call(); }, fsyncSync: (call) => { log.push('durable'); return call(); },
    unlinkSync: noting('change'), renameSync: noting('change'), linkSync: noting('change'),
  };
  const report = await Object.entries(watched).reduce((act, [step, watch]) => () => whileDisk(step, watch, act), () => bring())();
  const contents = sealed.changes.filter(({ after }) => after !== null).length;
  assert.deepEqual([report.ok, open.size, log.indexOf('change'), log.filter((entry) => entry === 'durable').length], [true, 0, contents + 1, contents + 1]);
});

test('the reason of a stop is the right one', async (t) => {
  const stoppedBy = async (step, act) => {
    const { root, bring } = await runIn(t, TREE, WORK);
    const { ok, code, reason, unsure } = await whileDisk(step, act(root), () => bring());
    assert.deepEqual([ok, code], [false, 'import_stopped']);
    return [reason.split('.')[0], unsure];
  };
  const onceAt = (path, act) => (root) => {
    let isDone = false;
    return (call, ...places) => {
      if (!isDone && places.some((place) => String(place) === join(root, path))) { isDone = true; return act(root, call); }
      return call();
    };
  };
  assert.deepEqual(await stoppedBy('renameSync', onceAt('one', failing('EROFS'))), ['The disk refused a change (EROFS)', []]);
  assert.deepEqual(await stoppedBy('linkSync', onceAt('a/new', (root, call) => { writeFileSync(join(root, 'a/new'), 'mine'); return call(); })), ['A file of the project changed meanwhile', ['a/new']]);
  assert.deepEqual((await stoppedBy('unlinkSync', onceAt('two', (root, call) => { mkdirSync(join(root, 'a/.git')); return call(); })))[0], 'A changed file lies in a submodule or in a separate repository');
  // Saved again right after it was put in place.
  const again = (root) => (call, place) => { if (String(place).includes('.agy-import-') && existsSync(join(root, 'one')) && readFileSync(join(root, 'one'), 'utf8') === 'changed') writeFileSync(join(root, 'one'), 'mine'); return call(); };
  assert.deepEqual(await stoppedBy('unlinkSync', again), ['A file of the project changed right after it was written', ['one']]);
  const { bring } = await runIn(t, TREE, WORK);
  await assert.rejects(whileDisk('renameSync', () => { throw new TypeError('a mistake'); }, () => bring()), TypeError);
});

test('files that share their content through a second name, and an unused import, are left as they are', async (t) => {
  const { root, bring } = await runIn(t, TREE, WORK);
  linkSync(join(root, 'one'), join(root, 'shared'));
  assert.equal((await bring()).ok, true);
  assert.deepEqual([readFileSync(join(root, 'shared'), 'utf8'), readFileSync(join(root, 'one'), 'utf8')], ['1', 'changed'], 'the other name keeps the old content, as with git');
  const idle = await runIn(t, TREE, () => {});
  const report = await idle.bring();
  assert.deepEqual([report.ok, report.written, idle.sealed.changes, readdirSync(idle.root).some((name) => name.startsWith('.agy'))], [true, [], [], false]);
  truncateSync(idle.set.place, 0);
  assert.equal((await idle.bring()).code, 'changeset_altered');
});
