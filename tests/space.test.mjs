// SPDX-License-Identifier: Apache-2.0
/** @file Checks that reservations never pass a limit, that sizes and digests describe what really lies on the disk, and that the counts survive a crash at any step. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { MOST_DEPTH, MOST_ENTRIES, fingerprintOf, sizeOf } from '../plugins/agy/scripts/lib/measure.mjs';
import { USES, basisOf, mayUse } from '../plugins/agy/scripts/lib/record-trust.mjs';
import { correct, giveBack, note, reservationsIn as presentIn, reserve, spaceOf, wouldFit } from '../plugins/agy/scripts/lib/space.mjs';
import { LIMITS, MOST, counted, hintsOf, judge, nameOf, reservationOf, usageOf } from '../plugins/agy/scripts/lib/space-rule.mjs';
import { addObject, measureObject, rebuildSpace, sealObject } from '../plugins/agy/scripts/lib/task-objects.mjs';
import { areaFolder, journalFolder, objectPlace } from '../plugins/agy/scripts/lib/task-places.mjs';
import { filesBelow } from './view-stage.mjs';
import { NOW } from './authorization-stage.mjs';
import { forAll } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';
import { USER } from './instance-stage.mjs';
import { clock, failing, formFor, limitsWith, reservationsIn, stateOf, stoppedAt, taskIn, withDisk } from './records-stage.mjs';

const KEYS = ['a', 'b', 'c'].map((letter) => letter.repeat(64));
const idOf = (number) => number.toString(16).padStart(16, '0');
const STAGES = ['reserved', 'measured', 'sealed'];
const reservation = (fields = {}) => ({ task: KEYS[0], object: idOf(1), bytes: 10, entries: 1, stage: 'reserved', ...fields });
const planOf = (path, fields = {}) => ({ class: 'run', path, shape: 'file', bytes: 100, entries: 1, ...fields });
const treeOf = (path, fields = {}) => planOf(path, { shape: 'tree', bytes: 1000, entries: 20, ...fields });

test('a reservation is a name and nothing else is one', () => {
  forAll(300, 341, (random) => {
    const one = reservation({ bytes: Math.floor(random() * 1e15), entries: Math.floor(random() * 1e6), stage: STAGES[Math.floor(random() * 3)] });
    assert.deepEqual(reservationOf(nameOf(one)), one);
  });
  for (const huge of [MOST, MOST + 1, 1e18, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, Infinity]) assert.deepEqual(reservationOf(nameOf(reservation({ bytes: huge, entries: huge }))), reservation({ bytes: MOST, entries: MOST }), String(huge));
  const name = nameOf(reservation());
  for (const wrong of ['', 'x', name.slice(1), `${name}x`, name.replace('.reserved', '.half'), name.replace('.10.', '.-1.'), name.replace('.10.', '.1e3.'), name.toUpperCase()]) assert.equal(reservationOf(wrong), null, wrong);
});

test('the sums hold for any set, only the latest stage of an object counts, and a limit is met exactly', () => {
  forAll(2000, 342, (random) => {
    const last = Array.from({ length: Math.floor(random() * 12) }, (_, index) => reservation({ task: KEYS[Math.floor(random() * 3)], object: idOf(index), bytes: Math.floor(random() * 50), entries: Math.floor(random() * 4), stage: STAGES[Math.floor(random() * 3)] }));
    const earlier = last.flatMap((one) => STAGES.slice(0, STAGES.indexOf(one.stage)).filter(() => random() < 0.7).map((stage) => ({ ...one, stage, bytes: Math.floor(random() * 90), entries: 9 })));
    const sum = (list) => ({ bytes: list.reduce((total, { bytes }) => total + bytes, 0), entries: list.reduce((total, { entries }) => total + entries, 0) });
    const usage = usageOf([...earlier, ...last].sort(() => random() - 0.5), KEYS[0]);
    assert.deepEqual(usage, { task: sum(last.filter(({ task }) => task === KEYS[0])), installation: sum(last), finished: sum(last.filter(({ stage }) => stage === 'sealed')) });
    const limits = limitsWith({ task: { bytes: usage.task.bytes, entries: usage.task.entries }, installation: { bytes: usage.installation.bytes, entries: usage.installation.entries } });
    assert.equal(judge(usage, limits).ok, true);
    for (const [scope, unit] of [['task', 'bytes'], ['task', 'entries'], ['installation', 'bytes'], ['installation', 'entries']]) {
      const less = { ...limits, [scope]: { ...limits[scope], [unit]: limits[scope][unit] - 1 } };
      assert.equal(judge(usage, less).code, 'quota_exceeded', `${scope} ${unit}`);
    }
  });
  assert.deepEqual(counted([reservation({ bytes: 5, entries: 9 }), reservation({ bytes: 7, entries: 2 })]), [reservation({ bytes: 7, entries: 9 })], 'of two sizes of one stage the larger parts count');
});

test('a hint appears from 80 percent of any limit on', () => {
  const limits = limitsWith({ task: { bytes: 100, entries: 10 }, installation: { bytes: 1000, entries: 100 } });
  const usage = (task, installation) => ({ task: { bytes: 0, entries: 0, ...task }, installation: { bytes: 0, entries: 0, ...installation } });
  const cases = [[{ bytes: 79 }, {}, []], [{ bytes: 80 }, {}, ['task']], [{ entries: 7 }, {}, []], [{ entries: 8 }, {}, ['task']], [{}, { bytes: 799 }, []], [{}, { bytes: 800 }, ['installation']], [{ bytes: 100 }, { entries: 80 }, ['task', 'installation']]];
  for (const [task, installation, expected] of cases) assert.deepEqual(hintsOf(usage(task, installation), limits), expected, JSON.stringify([task, installation]));
  assert.deepEqual([LIMITS.task, LIMITS.installation], [{ bytes: 268_435_456, entries: 10_000 }, { bytes: 1_073_741_824, entries: 25_000 }]);
});

test('a refused reservation leaves nothing, whether a limit, the disk or something strange refuses it', (t) => {
  const state = stateOf(t);
  const limits = limitsWith({ task: { bytes: 15, entries: 5 } });
  assert.deepEqual(reserve(state, reservation(), { limits }), { ok: true, hints: [] });
  assert.equal(reserve(state, reservation({ object: idOf(2) }), { limits }).code, 'quota_exceeded');
  assert.equal(reserve(state, reservation({ object: idOf(2), task: KEYS[1] }), { freeOf: () => 9 }).code, 'quota_exceeded');
  assert.equal(reserve(state, reservation({ object: idOf(2), task: KEYS[1] }), { freeOf: () => 10 }).ok, true);
  assert.throws(() => reserve(state, reservation({ object: idOf(3) }), { freeOf: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } }), { code: 'EIO' });
  const kept = reservationsIn(state);
  assert.equal(kept.length, 2);
  writeFileSync(join(state.folder, 'space', 'note.txt'), '');
  assert.throws(() => reserve(state, reservation({ object: idOf(4) })), { code: 'ESTRANGE' });
  assert.equal(spaceOf(state, null).code, 'state_unavailable');
  unlinkSync(join(state.folder, 'space', 'note.txt'));
  writeFileSync(join(state.folder, 'space', '.DS_Store'), '');
  assert.equal(spaceOf(state, null).ok, true);
  assert.deepEqual(reservationsIn(state).filter((name) => !name.startsWith('.')), kept);
});

test('whether several objects would fit is judged for all of them together, like their reservations, and nothing is noted', (t) => {
  const state = stateOf(t);
  const before = readdirSync(state.folder);
  const limits = limitsWith({ task: { bytes: 30, entries: 3 }, installation: { bytes: 45, entries: 9 } });
  const codeOf = (plans, task = KEYS[0], freeOf = () => 1000) => { const { ok, code } = wouldFit(state, task, plans, { limits, freeOf }); return ok ? 'ok' : code; };
  const ten = { bytes: 10, entries: 1 };
  assert.deepEqual([codeOf([ten, ten, ten]), codeOf([ten, ten, { ...ten, bytes: 11 }]), codeOf([ten, ten, { ...ten, entries: 2 }])], ['ok', 'quota_exceeded', 'quota_exceeded']);
  assert.deepEqual([codeOf([ten, ten], KEYS[0], () => 20), codeOf([ten, ten], KEYS[0], () => 19)], ['ok', 'quota_exceeded']);
  assert.deepEqual(readdirSync(state.folder), before);
  note(state, reservation({ bytes: 20, task: KEYS[1] }));
  assert.deepEqual([codeOf([ten, ten]), codeOf([ten, ten, ten]), codeOf([ten], KEYS[1]), codeOf([ten, ten], KEYS[1])], ['ok', 'quota_exceeded', 'ok', 'quota_exceeded']);
  writeFileSync(join(state.folder, 'space', 'note.txt'), '');
  assert.equal(codeOf([ten]), 'state_unavailable');
});

test('a correction makes exactly the due sizes count, whatever was noted before, and touches no other object', (t) => {
  const state = stateOf(t);
  const other = reservation({ object: idOf(2), bytes: 77 });
  note(state, other);
  forAll(150, 343, (random) => {
    const sizes = () => ({ bytes: Math.floor(random() * 3), entries: 1 + Math.floor(random() * 2), stage: STAGES[Math.floor(random() * 3)] });
    const before = Array.from({ length: Math.floor(random() * 5) }, () => reservation(sizes()));
    for (const one of before) note(state, one);
    const due = random() < 0.2 ? [] : [reservation(sizes())];
    const seen = presentIn(state).filter(({ object }) => object === idOf(1));
    const wasRight = JSON.stringify(counted(seen).map(nameOf)) === JSON.stringify(due.map(nameOf));
    assert.equal(correct(state, seen, due), wasRight ? 0 : 1);
    assert.deepEqual(counted(presentIn(state)).map(nameOf).sort(), [...due, other].map(nameOf).sort());
  });
  giveBack(state, reservation());
  giveBack(state, reservation());
  assert.deepEqual(reservationsIn(state), [nameOf(other)]);
});

test('the report keeps finished material, the limits and the disk apart, and creates nothing', (t) => {
  const state = stateOf(t);
  const before = readdirSync(state.folder);
  assert.deepEqual(spaceOf(state, null, { freeOf: () => 7 }), { ok: true, task: { bytes: 0, entries: 0 }, installation: { bytes: 0, entries: 0 }, finished: { bytes: 0, entries: 0 }, free: 7, hints: [] });
  assert.deepEqual(readdirSync(state.folder), before);
  for (const one of [reservation(), reservation({ bytes: 5, stage: 'sealed' }), reservation({ object: idOf(2), task: KEYS[1] })]) note(state, one);
  const { task, installation, finished, free } = spaceOf(state, KEYS[0]);
  assert.deepEqual([task, installation, finished], [{ bytes: 5, entries: 1 }, { bytes: 15, entries: 2 }, { bytes: 5, entries: 1 }]);
  assert.ok(Number.isSafeInteger(free) && free > 0);
});

test('a size counts every file, folder and link once and follows no link', (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'root');
  mkdirSync(join(root, 'sub', 'empty'), { recursive: true });
  writeFileSync(join(root, 'a.txt'), '12345');
  writeFileSync(join(root, 'sub', 'b c é.txt'), '123');
  writeFileSync(join(base, 'outside'), 'x'.repeat(1000));
  symlinkSync(join(base, 'outside'), join(root, 'link'));
  symlinkSync('.', join(root, 'sub', 'loop'));
  const size = sizeOf(root);
  assert.deepEqual([size.type, size.entries, size.bytes], ['folder', 7, 5 + 3 + join(base, 'outside').length + 1]);
  assert.deepEqual(sizeOf(join(root, 'a.txt')).bytes, 5);
  assert.equal(sizeOf(join(root, 'link')).type, 'link');
  const { dev, ino } = lstatSync(root, { bigint: true });
  assert.deepEqual(size.identity, { dev: String(dev), ino: String(ino) });
  assert.deepEqual({ ...fingerprintOf(root), digest: null }, { ...size, digest: null });
});

test('a digest changes with every name, type and content, and with nothing else', (t) => {
  const base = makeTempDir(t);
  const build = (name) => {
    const root = join(base, name);
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'a'), 'one');
    writeFileSync(join(root, 'sub', 'b'), 'x'.repeat(3 * 1024 * 1024 + 5));
    symlinkSync('a', join(root, 'link'));
    return root;
  };
  const first = build('first');
  const { digest } = fingerprintOf(first);
  assert.equal(fingerprintOf(build('second')).digest, digest);
  utimesSync(join(first, 'a'), 1, 1);
  chmodSync(join(first, 'a'), 0o600);
  assert.equal(fingerprintOf(first).digest, digest);
  const changes = [
    (root) => writeFileSync(join(root, 'a'), 'onf'), (root) => appendFileSync(join(root, 'sub', 'b'), 'y'), (root) => renameSync(join(root, 'a'), join(root, 'c')), (root) => renameSync(join(root, 'a'), join(root, 'sub', 'a')),
    (root) => mkdirSync(join(root, 'new')), (root) => { unlinkSync(join(root, 'link')); symlinkSync('b', join(root, 'link')); }, (root) => { unlinkSync(join(root, 'link')); writeFileSync(join(root, 'link'), 'a'); },
    (root) => unlinkSync(join(root, 'link')),
  ];
  const digests = changes.map((change, index) => {
    const root = build(`changed-${index}`);
    change(root);
    return fingerprintOf(root).digest;
  });
  assert.equal(new Set([digest, ...digests]).size, changes.length + 1);
});

test('a pipe is counted and never opened, and what cannot be read gives an error', { timeout: 20_000 }, (t) => {
  const base = makeTempDir(t);
  execFileSync('mkfifo', [join(base, 'pipe')]);
  assert.deepEqual([sizeOf(join(base, 'pipe')).type, fingerprintOf(base).entries], ['other', 2]);
  mkdirSync(join(base, 'closed'));
  writeFileSync(join(base, 'secret'), 'x');
  chmodSync(join(base, 'secret'), 0);
  assert.equal(sizeOf(base).entries, 4);
  if (USER !== 0) assert.throws(() => fingerprintOf(base), { code: 'EACCES' });
  chmodSync(join(base, 'closed'), 0);
  if (USER !== 0) assert.throws(() => sizeOf(base), { code: 'EACCES' });
  chmodSync(join(base, 'closed'), 0o700);
  assert.throws(() => sizeOf(join(base, 'gone')), { code: 'ENOENT' });
  assert.equal(MOST_ENTRIES, 100_000);
});

test('an object is a new private file or folder in the folder of its kind, and is noted with its identity', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const file = addObject(state, journal, planOf('one/a.txt'), { now: clock });
  const tree = addObject(state, journal, treeOf('s1', { class: 'snapshot' }), { now: clock });
  assert.deepEqual([file.path, tree.path], [join(dirname(state.folder), 'work', key, 'one', 'a.txt'), join(state.folder, 'tasks', key, 'snapshots', 's1')]);
  assert.deepEqual([areaFolder(state, key, 'work'), areaFolder(state, key, 'state')], [join(dirname(state.folder), 'work', key), join(state.folder, 'tasks', key)]);
  assert.deepEqual([statSync(file.path).mode & 0o777, statSync(file.path).size, statSync(tree.path).mode & 0o777, statSync(dirname(file.path)).mode & 0o777], [0o600, 0, 0o700, 0o700]);
  const objects = journal.look().view.objects;
  assert.deepEqual(objects.map((one) => [one.object, one.state, one.identity.ino]), [file, tree].map(({ object, path }) => [object, 'created', String(statSync(path, { bigint: true }).ino)]));
  assert.deepEqual(journal.look().records.slice(1).map(({ kind }) => kind), ['object_registered', 'object_created', 'object_registered', 'object_created']);
});

test('whatever refuses an object, its registration is withdrawn, its space is free and nothing foreign is touched', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const work = areaFolder(state, key, 'work');
  const add = (plan, options = {}) => addObject(state, journal, plan, { now: clock, ...options });
  mkdirSync(work, { recursive: true, mode: 0o700 });
  chmodSync(dirname(work), 0o700);
  writeFileSync(join(work, 'taken'), 'foreign');
  symlinkSync('/nowhere', join(work, 'link'));
  for (const path of ['taken', 'link']) for (const plan of [planOf(path), treeOf(path)]) assert.equal(add(plan).code, 'record_conflict', path);
  assert.equal(add(planOf('taken/below')).code, 'state_unavailable');
  mkdirSync(join(work, 'open'));
  chmodSync(join(work, 'open'), 0o755);
  assert.equal(add(planOf('open/a')).code, 'state_unavailable', 'a folder that others can enter');
  assert.equal(add(planOf('big', { bytes: LIMITS.task.bytes + 1 })).code, 'quota_exceeded');
  assert.equal(add(planOf('full'), { freeOf: () => 0 }).code, 'quota_exceeded');
  assert.deepEqual(new Set(journal.look().view.objects.map((one) => one.state)), new Set(['withdrawn']));
  assert.deepEqual(reservationsIn(state), []);
  assert.deepEqual(readdirSync(work).sort(), ['link', 'open', 'taken']);
  assert.equal(add(planOf('new')).ok, true);
  assert.equal(add(planOf('new')).code, 'record_conflict');
  assert.equal(reservationsIn(state).length, 1);
});

test('a seal notes the real size once, also beyond the reservation, and only for the object that was created', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const seal = (object) => sealObject(state, journal, object, { now: clock });
  const file = addObject(state, journal, planOf('a', { bytes: 3 }), { now: clock });
  writeFileSync(file.path, '123');
  const sealed = seal(file.object);
  assert.deepEqual([sealed.ok, sealed.bytes, sealed.entries, sealed.exceeded, sealed.digest], [true, 3, 1, false, fingerprintOf(file.path).digest]);
  assert.deepEqual(seal(file.object), sealed);
  assert.equal(seal(idOf(1)).code, 'record_conflict');
  const tree = addObject(state, journal, treeOf('t', { entries: 2 }), { now: clock });
  for (const name of ['x', 'y']) writeFileSync(join(tree.path, name), '12');
  assert.deepEqual([seal(tree.object).exceeded, spaceOf(state, key).task], [true, { bytes: 7, entries: 4 }]);
  const large = addObject(state, journal, planOf('l', { bytes: 1 }), { now: clock });
  writeFileSync(large.path, '12');
  assert.equal(seal(large.object).exceeded, true);
  const swaps = { file: (path) => { renameSync(path, `${path}-old`); writeFileSync(path, ''); }, gone: (path) => unlinkSync(path), link: (path) => { renameSync(path, `${path}-old`); symlinkSync(`${path}-old`, path); }, folder: (path) => { unlinkSync(path); mkdirSync(path); } };
  for (const [name, swap] of Object.entries(swaps)) {
    const { object, path } = addObject(state, journal, planOf(name), { now: clock });
    swap(path);
    assert.equal(seal(object).code, 'object_unproven', name);
    assert.equal(journal.look().view.objects.find((one) => one.object === object).state, 'created', name);
  }
  assert.deepEqual(spaceOf(state, key).finished, { bytes: 9, entries: 5 });
});

test('a measured object takes its real size from then on, may still grow, and is sealed as usual', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const tree = addObject(state, journal, treeOf('t', { bytes: 5000, entries: 50 }), { now: clock });
  writeFileSync(join(tree.path, 'x'), '1234');
  assert.deepEqual([measureObject(state, journal, tree.object).ok, spaceOf(state, key).task], [true, { bytes: 4, entries: 2 }]);
  writeFileSync(join(tree.path, 'y'), '12');
  assert.deepEqual([sealObject(state, journal, tree.object, { now: clock }).bytes, spaceOf(state, key).task], [6, { bytes: 6, entries: 3 }]);
  for (const object of [tree.object, idOf(1)]) assert.equal(measureObject(state, journal, object).code, 'record_conflict');
});

test('wherever a program stops, the records are whole, name everything on the disk, and the rebuilt counts are the real sizes', (t) => {
  let step = 0;
  for (let wasStopped = true; wasStopped;) {
    step += 1;
    const state = stateOf(t);
    const rebuild = () => rebuildSpace(state, { isStopped: () => true });
    const { task: { key } } = formFor(state);
    wasStopped = stoppedAt(step, () => {
      const { journal } = taskIn(state);
      const [file, tree] = [planOf('deep/a', { class: 'exchange' }), treeOf('t')].map((plan) => addObject(state, journal, plan, { now: clock }));
      appendFileSync(file.path, '1234');
      appendFileSync(join(tree.path, 'x'), '123');
      for (const { object } of [file, tree]) assert.equal(sealObject(state, journal, object, { now: clock }).ok, true);
    });
    const look = openJournal(state, key).look();
    assert.equal(look.ok, true, `step ${step}: ${look.reason}`);
    const named = look.view.objects.filter(({ state: reached }) => reached !== 'withdrawn').map((one) => objectPlace(state, key, one)).filter((path) => existsSync(path));
    const found = ['state', 'work'].map((area) => areaFolder(state, key, area)).flatMap((own) => (existsSync(own) ? filesBelow(own).map((name) => join(own, name)) : []));
    const isKnown = (path) => named.some((place) => path === place || path.startsWith(`${place}/`)) || path.startsWith(`${journalFolder(state, key)}/`);
    assert.deepEqual(found.filter((path) => !isKnown(path)), [], `step ${step}: files without a record`);
    assert.equal(rebuild().ok, true);
    const sizes = named.map((path) => sizeOf(path));
    const real = { bytes: sizes.reduce((sum, { taken }) => sum + taken, 0), entries: sizes.reduce((sum, { entries }) => sum + entries, 0) };
    assert.deepEqual(spaceOf(state, key).task, real, `step ${step}`);
    assert.deepEqual(rebuild(), { ok: true, corrected: 0, unmeasured: [], unproven: [] }, `step ${step}`);
    const next = withDisk('fsyncSync', () => undefined, () => addObject(state, taskIn(state).journal, planOf('next'), { now: clock }));
    assert.equal(next.ok, true, `step ${step}: the task goes on`);
  }
  assert.ok(step > 60, `${step} steps`);
});

test('a rebuild leaves the reservations of a running, a damaged and an unknown task alone', (t) => {
  const state = stateOf(t);
  const tasks = ['running', 'damaged', 'closed'].map((id) => taskIn(state, { fields: { task: { id } } }));
  const [running, damaged, closed] = tasks;
  const trees = tasks.map(({ journal }) => addObject(state, journal, treeOf('t'), { now: clock }));
  const unknown = reservation({ bytes: 33 });
  note(state, unknown);
  writeFileSync(join(state.folder, 'tasks', damaged.key, 'journal', '000002.json'), '{}');
  const answer = rebuildSpace(state, { isStopped: (task) => task !== running.key });
  assert.deepEqual([answer.ok, answer.corrected, answer.unproven.sort()], [true, 1, [damaged.key, unknown.task].sort()]);
  assert.deepEqual([running, damaged, closed].map(({ key }) => spaceOf(state, key).task), [{ bytes: 1000, entries: 20 }, { bytes: 1000, entries: 20 }, { bytes: 0, entries: 1 }]);
  assert.deepEqual(spaceOf(state, unknown.task).task, { bytes: 33, entries: 1 });
  rmSync(trees[2].path, { recursive: true });
  rebuildSpace(state, { isStopped: (task) => task === closed.key });
  assert.deepEqual(spaceOf(state, closed.key).task, { bytes: 0, entries: 0 });
  assert.equal(existsSync(trees[0].path), true);
});

test('what cannot be measured counts as a whole task and is named, and its size stays while the task runs', (t) => {
  const state = stateOf(t);
  const limits = limitsWith({ task: { bytes: 5000, entries: 30 }, installation: { bytes: 6000, entries: 100 } });
  const { journal, key } = taskIn(state);
  const other = taskIn(state, { fields: { task: { id: 'task-2' } } });
  const { object, path } = addObject(state, journal, treeOf('t'), { limits, now: clock });
  const rebuild = (isStopped) => rebuildSpace(state, { isStopped: () => isStopped, limits });
  // WHY: a closed folder would not stop an administrator, so the answer of the system is replaced.
  const closed =(act) => withDisk('lstatSync', (call, name) => (String(name).endsWith('/t/sub') ? failing('EACCES')() : call()), act);
  mkdirSync(join(path, 'sub'));
  const answer = closed(() => rebuild(true));
  assert.deepEqual([answer.corrected, answer.unmeasured, spaceOf(state, key).task], [1, [{ task: key, object }], { bytes: 5000, entries: 30 }]);
  assert.equal(addObject(state, other.journal, planOf('a', { bytes: 1001 }), { limits, now: clock }).code, 'quota_exceeded');
  assert.equal(closed(() => sealObject(state, journal, object, { limits, now: clock })).code, 'object_unproven');
  rebuild(false);
  assert.deepEqual(spaceOf(state, key).task, { bytes: 5000, entries: 30 }, 'the task runs again, and the object is still as large');
  assert.deepEqual([rebuild(true).unmeasured, spaceOf(state, key).task], [[], { bytes: 0, entries: 2 }], 'now it can be measured');
  rebuild(false);
  assert.deepEqual(spaceOf(state, key).task, { bytes: 1000, entries: 20 }, 'a running task gets its upper size back');
});

test('an object that was found too large does not change the size of another one', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const [large, small] = ['large', 'small'].map((path) => addObject(state, journal, planOf(path), { now: clock }));
  writeFileSync(large.path, 'x'.repeat(5000));
  note(state, { task: key, object: large.object, bytes: 5000, entries: 1, stage: 'measured' });
  assert.equal(rebuildSpace(state, { isStopped: () => false }).corrected, 0);
  assert.deepEqual(counted(presentIn(state)).map(({ object, bytes }) => [object, bytes]).sort(), [[large.object, 5000], [small.object, 100]].sort());
});

test('an object of any size blocks at most its own task and is never read', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const other = taskIn(state, { fields: { task: { id: 'task-2' } } });
  const { object, path } = addObject(state, journal, planOf('huge'), { now: clock });
  // WHY: some file systems hold no file of this size, so the answer of the system is replaced where it cannot be created.
  const huge = 2n ** 50n * 8n;
  const asHuge = (act) => withDisk('lstatSync', (call, name) => (String(name) === path ? Object.assign(call(), { size: huge }) : call()), () => withDisk('readSync', () => assert.fail('the content is read'), act));
  const refused = asHuge(() => sealObject(state, journal, object, { now: clock }));
  assert.deepEqual([refused.code, refused.reason], ['object_unproven', 'The object is larger than a whole task may be.']);
  assert.equal(asHuge(() => rebuildSpace(state, { isStopped: () => true })).ok, true);
  assert.equal(asHuge(() => rebuildSpace(state, { isStopped: () => true })).ok, true, 'and again');
  assert.deepEqual(spaceOf(state, key).task, { bytes: MOST, entries: 1 });
  assert.equal(addObject(state, other.journal, planOf('a'), { now: clock }).code, 'quota_exceeded', 'the space is taken, and nothing is broken');
  assert.deepEqual(rebuildSpace(state, { isStopped: () => true }).unproven, []);
  assert.equal(addObject(state, other.journal, planOf('a'), { now: clock }).ok, true, 'after the object shrank everything works again');
});

test('a rebuild uses what the running program remembers of a journal', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  addObject(state, journal, planOf('a'), { now: clock });
  for (const name of ['000002.json', '000003.json']) unlinkSync(join(state.folder, 'tasks', key, 'journal', name));
  const before = reservationsIn(state);
  assert.deepEqual(rebuildSpace(state, { isStopped: () => true, journalOf: () => journal }), { ok: true, corrected: 0, unmeasured: [], unproven: [key] });
  assert.deepEqual(reservationsIn(state), before);
});

test('data beside the content of a file counts, and only so many entries are looked at', (t) => {
  const base = makeTempDir(t);
  const file = join(base, 'file');
  writeFileSync(file, 'x');
  assert.deepEqual([sizeOf(file).bytes, sizeOf(file).taken], [1, 1]);
  const taken = (stats) => withDisk('lstatSync', (call, name) => (String(name) === file ? Object.assign(call(), stats) : call()), () => sizeOf(file).taken);
  assert.deepEqual([taken({ blocks: 8n, blksize: 4096n }), taken({ blocks: 9n, blksize: 4096n }), taken({ blocks: 8n, blksize: 0n }), taken({ blocks: 2000n, blksize: 4096n }), taken({ blocks: 0n })], [1, 4608, 1, 1_024_000, 1]);
  // A folder of ext4 keeps the size of the names that it once held.
  const ofFolder = (blocks) => withDisk('lstatSync', (call, name) => (String(name) === base ? Object.assign(call(), { blocks, blksize: 4096n, size: blocks * 512n }) : call()), () => sizeOf(base));
  assert.deepEqual([ofFolder(8n), ofFolder(16n)].map(({ bytes, taken: all }) => [bytes, all]), [[1, 1], [1, 8193]]);
  if (process.platform === 'darwin') {
    writeFileSync(`${file}/..namedfork/rsrc`, 'y'.repeat(1_000_000));
    assert.equal(sizeOf(file).bytes, 1);
    assert.ok(sizeOf(file).taken >= 1_000_000);
  }
  for (const name of ['a', 'b', 'c']) writeFileSync(join(base, name), '');
  assert.equal(sizeOf(base, 5).entries, 5);
  assert.throws(() => sizeOf(base, 4), { code: 'ETOOMANY' });
  assert.throws(() => fingerprintOf(base, { most: 4 }), { code: 'ETOOMANY' });
  const read = [];
  assert.throws(() => withDisk('lstatSync', (call, name) => { read.push(name); return call(); }, () => sizeOf(base, 2)), { code: 'ETOOMANY' });
  assert.equal(read.length, 3);
});

test('only so many folders may lie inside each other', (t) => {
  const base = makeTempDir(t);
  const nested = (depth) => join(base, String(depth), ...Array(depth).fill('d'));
  for (const depth of [MOST_DEPTH - 1, MOST_DEPTH]) mkdirSync(nested(depth), { recursive: true });
  assert.equal(sizeOf(join(base, String(MOST_DEPTH - 1))).entries, MOST_DEPTH);
  assert.throws(() => sizeOf(join(base, String(MOST_DEPTH))), { code: 'ETOODEEP' });
});

test('a hard link in a folder is counted under each of its names', (t) => {
  const base = makeTempDir(t);
  writeFileSync(join(base, 'a'), '123');
  linkSync(join(base, 'a'), join(base, 'b'));
  assert.deepEqual([fingerprintOf(base).bytes, fingerprintOf(base).entries], [6, 3]);
});

test('old records may be used exactly as the table of the design says', () => {
  const allowed = {
    new_task: ['held', 'protected', 'unprotected', 'changed'],
    read_result: ['held', 'protected', 'unprotected', 'changed'],
    resume_read: ['held', 'protected', 'unprotected', 'changed'],
    resume_write: ['held', 'protected'],
    import: ['held', 'protected'],
    release: ['held', 'protected'],
  };
  assert.deepEqual(Object.keys(USES).sort(), Object.keys(allowed).sort());
  for (const [use, bases] of Object.entries(allowed)) {
    for (const basis of ['held', 'protected', 'unprotected', 'changed']) {
      const answer = mayUse(use, basis);
      assert.equal(answer.ok, bases.includes(basis), `${use} ${basis}`);
      if (answer.ok) assert.equal(answer.verified, ['held', 'protected'].includes(basis), `${use} ${basis}`);
      else assert.deepEqual([answer.code, answer.remedy.length > 0], ['state_integrity_unproven', true]);
    }
  }
});

test('records count as protected only when every fact speaks for it', () => {
  const file = { uid: 7, mode: 0o100600, modified: 200, changed: 200 };
  const facts = (fields = {}, { files = {}, folder = {}, at = 200 } = {}) => ({
    look: { records: [{ kind: 'receipt', at: 200 }, { kind: 'receipt', at }], files: [file, { ...file, ...files }], folders: [{ uid: 7, mode: 0o40700 }, { uid: 7, mode: 0o40700, ...folder }] },
    held: null, protectedSince: 100, user: 7, now: 300, ...fields,
  });
  assert.equal(basisOf(facts()), 'protected');
  assert.equal(basisOf(facts({ protectedSince: 200, now: 200 })), 'protected', 'both ends count');
  // The system states the times of a file with fractions of a millisecond, and the clock of the program has none.
  assert.equal(basisOf(facts({ protectedSince: 200, now: 200 }, { files: { modified: 200.4, changed: 200.999 } })), 'protected', 'the same millisecond');
  for (const times of [{ changed: 201 }, { modified: 201.2 }, { changed: 199.999 }, { modified: 199.5 }]) assert.equal(basisOf(facts({ protectedSince: 200, now: 200 }, { files: times })), 'unprotected', JSON.stringify(times));
  assert.deepEqual([true, false].map((held) => basisOf(facts({ held, protectedSince: null }))), ['held', 'changed']);
  assert.equal(basisOf(facts({ held: false })), 'changed', 'a protection does not outweigh what this program knows');
  const doubts = [
    [{ protectedSince: null }], [{ protectedSince: 201 }], [{ now: 199 }], [{ user: 8 }],
    [{}, { files: { uid: 8 } }], [{}, { files: { mode: 0o100620 } }], [{}, { files: { mode: 0o100602 } }], [{}, { files: { modified: 99 } }], [{}, { files: { changed: 99 } }], [{}, { files: { modified: 301 } }], [{}, { files: { changed: 301 } }],
    [{}, { folder: { uid: 8 } }], [{}, { folder: { mode: 0o40720 } }], [{}, { at: 99 }], [{}, { at: 301 }],
  ];
  for (const [fields, parts] of doubts) assert.equal(basisOf(facts(fields, parts)), 'unprotected', JSON.stringify([fields, parts]));
  assert.equal(basisOf(facts({ look: { records: [], files: [], folders: [] } })), 'unprotected', 'no record proves nothing');
});
