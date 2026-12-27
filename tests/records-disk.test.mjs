// SPDX-License-Identifier: Apache-2.0
/** @file Checks journal, space and objects while the disk fails or another program acts at exactly the worst moment. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { fingerprintOf, sizeOf } from '../plugins/agy/scripts/lib/measure.mjs';
import { keepForm } from '../plugins/agy/scripts/lib/prepared-form.mjs';
import { onDisk } from '../plugins/agy/scripts/lib/private-folder.mjs';
import { mayRelease } from '../plugins/agy/scripts/lib/release-rule.mjs';
import { giveBack, note, reservationsIn as presentIn, reserve, spaceOf } from '../plugins/agy/scripts/lib/space.mjs';
import { usageOf } from '../plugins/agy/scripts/lib/space-rule.mjs';
import { addObject, areaFolder, rebuildSpace, sealObject } from '../plugins/agy/scripts/lib/task-objects.mjs';
import { NOW, noticeFor, startOf } from './authorization-stage.mjs';
import { makeTempDir } from './helpers.mjs';
import { atFirst, clock, failing, formFor, limitsWith, reservationsIn, stateOf, taskIn, withDisk } from './records-stage.mjs';

const planOf = (path, fields = {}) => ({ area: 'work', path, class: 'run', shape: 'file', bytes: 100, entries: 1, ...fields });
const isIn = (part) => (path) => String(path).includes(part);
const receipt = (form, action) => ({ kind: 'receipt', form: form.digest, action, at: NOW });
const statesIn = (journal) => journal.look().view.objects.map(({ state }) => state);

test('a record that the disk takes only in part is refused and leaves no record', (t) => {
  const state = stateOf(t);
  const form = formFor(state, { rights: { read: Array.from({ length: 200 }, (_, index) => `folder-${index}/`) } });
  // WHY: the limit of a shell on the size of files is the only way without mocks to make the system accept a part of a write. It is 512 or 1024 bytes; the record has some thousand.
  const script = fileURLToPath(new URL('records-short-write.mjs', import.meta.url));
  // WHY: a report on the coverage of the tests would be cut off by the same limit.
  const env = { NODE_V8_COVERAGE: '' };
  const out = execFileSync('/bin/sh', ['-c', 'ulimit -f 1; exec "$0" "$@"', process.execPath, script, JSON.stringify({ state, form })], { encoding: 'utf8', env });
  assert.deepEqual(JSON.parse(out), { ok: false, code: 'state_unavailable' });
  assert.deepEqual(readdirSync(join(state.folder, 'tasks', form.task.key, 'journal')), []);
  assert.equal(keepForm(state, openJournal(state, form.task.key), form, { requestId: null, now: clock }).ok, true, 'the task is not blocked');
});

test('on a disk that is full or knows no hard links no half record appears', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  const folder = join(state.folder, 'tasks', key, 'journal');
  const add = () => journal.append(() => ({ record: receipt(form, 'one') }));
  for (const [name, code] of [['linkSync', 'ENOTSUP'], ['linkSync', 'ENOSPC'], ['fsyncSync', 'EIO'], ['openSync', 'EMFILE']]) {
    const refused = withDisk(name, atFirst(name === 'openSync' ? isIn('.tmp') : () => true, failing(code)), add);
    assert.deepEqual([refused.code, refused.recorded], ['state_unavailable', undefined], `${name} ${code}`);
    assert.deepEqual(readdirSync(folder), ['000001.json'], `${name} ${code}`);
  }
  assert.equal(add().number, 2);
});

test('a record whose flush fails counts as an own record, and the answer says so', (t) => {
  const state = stateOf(t);
  const { journal, form } = taskIn(state);
  journal.append(() => ({ record: noticeFor(form) }));
  const flushOfFolder = (count) => {
    let left = count;
    return (call, path) => (String(path).endsWith('journal') && (left -= 1) === 0 ? failing('EIO')() : call());
  };
  const start = () => journal.append((look) => {
    const answer = mayRelease(form, 'run', look, { now: NOW, verdict: null, verdictKeys: null });
    return answer.ok ? { record: startOf(form) } : answer;
  });
  const unsure = withDisk('openSync', flushOfFolder(1), start);
  assert.deepEqual([unsure.ok, unsure.code, unsure.recorded], [false, 'state_unavailable', true]);
  assert.deepEqual([journal.look().foreign, journal.look().trusted.has(2)], [0, true]);
  assert.equal(start().code, 'already_released', 'a start that may have been recorded never happens twice');
  assert.deepEqual(journal.confirm(), { ok: true });
  assert.equal(withDisk('openSync', flushOfFolder(1), () => journal.confirm()).code, 'state_unavailable');
});

test('a record that cannot be opened or read now is no damage', (t) => {
  const state = stateOf(t);
  const { journal } = taskIn(state);
  const always = (name, fits, code) => withDisk(name, (call, ...args) => (fits(...args) ? failing(code)() : call()), () => journal.look());
  assert.equal(always('openSync', isIn('000001.json'), 'EMFILE').code, 'state_unavailable');
  assert.equal(always('readFileSync', (file) => typeof file === 'number', 'EIO').code, 'state_unavailable');
  assert.equal(journal.look().ok, true);
});

test('a disk that does not answer about space or an object gives a refusal and no size', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const { object, path } = addObject(state, journal, planOf('a'), { now: clock });
  const before = reservationsIn(state);
  assert.equal(withDisk('readdirSync', atFirst(isIn('/space'), failing('EIO')), () => spaceOf(state, key)).code, 'state_unavailable');
  assert.equal(withDisk('lstatSync', atFirst((name) => name === path, failing('EIO')), () => sealObject(state, journal, object, { now: clock })).code, 'state_unavailable');
  assert.deepEqual([reservationsIn(state), statesIn(journal)], [before, ['created']]);
});

test('the whole way to the first record is flushed, whoever created it', (t) => {
  const state = stateOf(t);
  const form = formFor(state);
  const keep = () => keepForm(state, openJournal(state, form.task.key), form, { requestId: 'request-1', now: clock });
  const own = join(state.folder, 'tasks', form.task.key);
  // The program stops right behind the creation of a folder, before its name has reached the disk.
  assert.equal(withDisk('openSync', atFirst((path) => path === own, failing('EIO')), keep).code, 'state_unavailable');
  mkdirSync(join(own, 'journal'), { mode: 0o700 });
  const flushed = [];
  assert.equal(withDisk('openSync', (call, path) => { flushed.push(String(path)); return call(); }, keep).ok, true);
  for (const folder of [join(own, 'journal'), own, join(state.folder, 'tasks'), join(state.folder, 'requests'), state.folder, dirname(state.folder)]) assert.ok(flushed.includes(folder), folder);
});

test('an error that does not come from the disk is no refusal', () => {
  assert.throws(() => onDisk(() => null.x), TypeError);
  assert.throws(() => onDisk(failing('ERR_INVALID_ARG_TYPE')), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.equal(onDisk(failing('EIO')).reason, 'The data folder cannot be used (EIO).');
});

test('an object is registered and reserved before anything of it exists', (t) => {
  const state = stateOf(t);
  for (const [name, shape] of [['openSync', 'file'], ['mkdirSync', 'tree']]) {
    const { journal, key } = taskIn(state, { fields: { task: { id: `task-${shape}` } } });
    const [before, at] = [reservationsIn(state).length, []];
    const watch = (call, path) => {
      at.push([path, statesIn(journal), reservationsIn(state).length - before, existsSync(path)]);
      return call();
    };
    // WHY: a rebuild relies on it that every reservation has a record.
    const atRecord = [];
    const recording = atFirst(() => true, (call) => { atRecord.push(reservationsIn(state).length - before); return call(); });
    const added = withDisk('linkSync', recording, () => withDisk(name, atFirst(isIn('/watched'), watch), () => addObject(state, journal, planOf('watched', { shape }), { now: clock })));
    assert.deepEqual(atRecord, [0], 'the record comes before the reservation');
    assert.deepEqual(at, [[join(areaFolder(state, key, 'work'), 'watched'), ['registered'], 1, false]], shape);
    assert.deepEqual([added.ok, existsSync(added.path), statesIn(journal)], [true, true, ['created']], shape);
  }
});

test('whichever step fails, a refused object leaves nothing and its place can be used again', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const work = areaFolder(state, key, 'work');
  const nthRecord = (count) => {
    let left = count;
    return (call) => ((left -= 1) === 0 ? failing('ENOSPC')() : call());
  };
  const faults = [
    ['linkSync', nthRecord(1), 'file'], ['linkSync', nthRecord(2), 'file'], ['linkSync', nthRecord(2), 'tree'], ['writeFileSync', atFirst(isIn('/space/'), failing('EIO')), 'file'], ['readdirSync', atFirst(isIn('/space'), failing('EIO')), 'file'],
    ['openSync', atFirst((path, flags) => String(path).endsWith('/thing') && flags === 'wx', failing('EACCES')), 'file'], ['chmodSync', atFirst(isIn('/thing'), failing('EIO')), 'tree'], ['lstatSync', atFirst(isIn('/thing'), failing('EIO')), 'file'],
    ['statfsSync', atFirst(() => true, failing('EIO')), 'file'], ['openSync', atFirst((path, flags) => path.endsWith('/journal') && flags === 'r', failing('EIO')), 'file'],
  ];
  for (const [index, [name, fault, shape]] of faults.entries()) {
    const refused = withDisk(name, fault, () => addObject(state, journal, planOf('thing', { shape }), { now: clock }));
    assert.deepEqual([refused.code, refused.recorded], ['state_unavailable', undefined], `${index} ${name}`);
    assert.deepEqual([existsSync(join(work, 'thing')), reservationsIn(state)], [false, []], `${index} ${name}`);
    assert.ok(statesIn(journal).every((one) => one === 'withdrawn'), `${index} ${name}`);
  }
  assert.equal(addObject(state, journal, planOf('thing'), { now: clock }).ok, true);
});

test('an object whose empty place cannot be removed any more stays registered and reserved', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const work = areaFolder(state, key, 'work');
  const broken = (names, act) => names.reduce((inner, name) => () => withDisk(name, (call, path) => (String(path).includes('/thing-') ? failing('EIO')() : call()), inner), act)();
  // The new file cannot be closed: its number is the only trace of it at that step.
  let opened = null;
  const closing = (act) => withDisk('openSync', (call, path) => { const fd = call(); if (String(path).includes('/thing-')) opened = fd; return fd; }, () =>
    withDisk('closeSync', (call, fd) => { call(); if (fd === opened) { opened = null; failing('EIO')(); } }, act));
  const add = (path, shape) => addObject(state, journal, planOf(path, { shape }), { now: clock });
  assert.equal(closing(() => add('thing-1', 'file')).code, 'state_unavailable');
  assert.deepEqual([existsSync(join(work, 'thing-1')), statesIn(journal), reservationsIn(state)], [false, ['withdrawn'], []]);
  assert.equal(broken(['unlinkSync'], () => closing(() => add('thing-2', 'file'))).code, 'state_unavailable');
  assert.equal(broken(['chmodSync', 'rmdirSync'], () => add('thing-3', 'tree')).code, 'state_unavailable');
  assert.deepEqual([existsSync(join(work, 'thing-2')), existsSync(join(work, 'thing-3'))], [true, true]);
  assert.deepEqual([statesIn(journal), reservationsIn(state).length], [['withdrawn', 'registered', 'registered'], 2]);
  assert.equal(rebuildSpace(state, { isStopped: () => true }).ok, true);
  assert.deepEqual(spaceOf(state, key).task, { bytes: 0, entries: 2 }, 'both are still counted');
});

test('when the disk fails for good, an object stays registered and reserved, and a rebuild finds it', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  let links = 0;
  const broken = withDisk('linkSync', (call) => ((links += 1) > 1 ? failing('EIO')() : call()), () => addObject(state, journal, planOf('thing'), { now: clock }));
  assert.equal(broken.code, 'state_unavailable');
  assert.deepEqual([statesIn(journal), reservationsIn(state).length, existsSync(join(areaFolder(state, key, 'work'), 'thing'))], [['registered'], 1, false]);
  assert.equal(rebuildSpace(state, { isStopped: () => true }).corrected, 1);
  assert.deepEqual(reservationsIn(state), []);
});

test('two programs that want the last space never both get it, whenever the second one acts', (t) => {
  const limits = limitsWith({ task: { bytes: 100, entries: 10 } });
  const moments = [['writeFileSync', 'before'], ['writeFileSync', 'after'], ['readdirSync', 'before'], ['readdirSync', 'after']];
  for (const [name, moment] of moments) {
    const state = stateOf(t);
    const { key } = taskIn(state);
    const ask = (object) => reserve(state, { task: key, object: object.repeat(16), bytes: 60, entries: 1 }, { limits });
    let second = null;
    const first = withDisk(name, atFirst(isIn('/space'), (call) => {
      if (moment === 'before') second = ask('b');
      const answer = call();
      if (moment === 'after') second = ask('b');
      return answer;
    }), () => ask('a'));
    assert.ok([first, second].filter(({ ok }) => ok).length <= 1, `${name} ${moment}`);
    assert.equal(spaceOf(state, key, { limits }).task.bytes, 60 * [first, second].filter(({ ok }) => ok).length, `${name} ${moment}`);
  }
});

test('a rebuild and a seal at the same moment end with the noted size, whichever comes first', (t) => {
  for (const moment of ['before', 'after']) {
    for (const fits of ['reserved', 'measured', 'sealed']) {
      const state = stateOf(t);
      const { journal, key } = taskIn(state);
      const { object, path } = addObject(state, journal, planOf('a'), { now: clock });
      writeFileSync(path, '12345');
      const other = () => rebuildSpace(state, { isStopped: () => true });
      const interrupted = atFirst((file) => String(file).endsWith(`.${fits}`), (call) => {
        if (moment === 'before') assert.equal(other().ok, true);
        const answer = call();
        if (moment === 'after') assert.equal(other().ok, true);
        return answer;
      });
      const sealed = withDisk('writeFileSync', interrupted, () => sealObject(state, journal, object, { now: clock }));
      assert.deepEqual([sealed.ok, sealed.bytes], [true, 5], `${moment} ${fits}`);
      assert.deepEqual(spaceOf(state, key).finished, { bytes: 5, entries: 1 }, `${moment} ${fits}`);
      // The other way round: the seal comes while the rebuild writes.
      const second = addObject(state, journal, planOf('b'), { now: clock });
      writeFileSync(second.path, '123');
      const rebuilt = withDisk('writeFileSync', atFirst(isIn('/space/'), (call) => {
        if (moment === 'before') sealObject(state, journal, second.object, { now: clock });
        const answer = call();
        if (moment === 'after') sealObject(state, journal, second.object, { now: clock });
        return answer;
      }), other);
      assert.equal(rebuilt.ok, true);
      assert.deepEqual(spaceOf(state, key).finished, { bytes: 8, entries: 2 }, `${moment} ${fits}`);
    }
  }
});

test('a rebuild that saw an object just before it was withdrawn takes its reservation back', (t) => {
  const state = stateOf(t);
  const { journal } = taskIn(state);
  journal.append(() => ({ record: { kind: 'object_registered', at: NOW, object: 'a'.repeat(16), ...planOf('a') } }));
  const withdraw = () => journal.append(() => ({ record: { kind: 'object_withdrawn', at: NOW, object: 'a'.repeat(16) } }));
  const answer = withDisk('writeFileSync', atFirst(isIn('/space/'), (call) => {
    assert.equal(withdraw().ok, true);
    return call();
  }), () => rebuildSpace(state, { isStopped: () => false }));
  assert.deepEqual([answer.ok, reservationsIn(state)], [true, []]);
});

test('a run that starts during a rebuild keeps its upper size', (t) => {
  // The run starts right after the question whether the task is stopped, or while the rebuild writes its first correction.
  for (const moment of ['question', 'correction']) {
    const state = stateOf(t);
    const { journal, key } = taskIn(state);
    if (moment === 'correction') writeFileSync(addObject(state, journal, planOf('old'), { now: clock }).path, '12');
    let isRunning = false;
    const start = () => {
      isRunning = true;
      assert.equal(addObject(state, journal, planOf('new', { bytes: 1000 }), { now: clock }).ok, true);
    };
    const isStopped = () => {
      const answer = !isRunning;
      if (moment === 'question' && answer) start();
      return answer;
    };
    const correction = atFirst((path) => String(path).endsWith('.measured'), (call) => { start(); return call(); });
    assert.equal(withDisk('writeFileSync', correction, () => rebuildSpace(state, { isStopped })).ok, true, moment);
    const sizes = presentIn(state).filter(({ task }) => task === key);
    assert.ok(usageOf(sizes, key).task.bytes >= 1000, `${moment}: ${JSON.stringify(sizes)}`);
    assert.equal(sizes.some(({ bytes, stage }) => bytes === 1000 && stage === 'reserved'), true, moment);
  }
});

test('an object is counted at every moment of a correction', (t) => {
  const state = stateOf(t);
  const limits = limitsWith({ task: { bytes: 100, entries: 10 } });
  const { journal, key } = taskIn(state);
  const { object } = addObject(state, journal, planOf('a'), { limits, now: clock });
  // The reservation got lost and a wrong one took its place.
  for (const one of presentIn(state)) giveBack(state, one);
  note(state, { task: key, object, bytes: 90, entries: 1, stage: 'reserved' });
  for (const [name, moment] of [['writeFileSync', 'before'], ['writeFileSync', 'after'], ['unlinkSync', 'before'], ['unlinkSync', 'after']]) {
    let other = null;
    const ask = () => { other = reserve(state, { task: key, object: 'b'.repeat(16), bytes: 60, entries: 1 }, { limits }); };
    withDisk(name, atFirst(isIn('/space/'), (call) => {
      if (moment === 'before') ask();
      call();
      if (moment === 'after') ask();
    }), () => rebuildSpace(state, { isStopped: () => false, limits }));
    assert.equal(other?.code, 'quota_exceeded', `${name} ${moment}`);
    assert.deepEqual(spaceOf(state, key).task, { bytes: 100, entries: 1 });
    for (const one of presentIn(state)) giveBack(state, one);
    note(state, { task: key, object, bytes: 90, entries: 1, stage: 'reserved' });
  }
});

test('a repeated answer is given only when the disk confirms the records, and no refusal names a path', (t) => {
  const state = stateOf(t);
  const { journal, form } = taskIn(state);
  const { object, path } = addObject(state, journal, planOf('a'), { now: clock });
  const seal = () => sealObject(state, journal, object, { now: clock });
  // As the system words it: with the path in the message.
  const denied = (name) => () => { throw Object.assign(new Error(`EACCES: permission denied, open '${name}'`), { code: 'EACCES' }); };
  const reasons = [
    withDisk('openSync', atFirst((name) => String(name) === path, denied(path)), seal),
    withDisk('lstatSync', (call, name) => (Buffer.isBuffer(name) && String(name) === path ? denied(path)() : call()), seal),
  ];
  for (const { code, reason } of reasons) {
    assert.equal(code, 'object_unproven');
    assert.match(reason, /^The object cannot be (?:read|measured) \(EACCES\)\.$/);
  }
  assert.equal(seal().ok, true);
  const noFlush = (act) => withDisk('fsyncSync', failing('EIO'), act);
  assert.equal(noFlush(seal).code, 'state_unavailable');
  assert.equal(noFlush(() => keepForm(state, journal, form, { requestId: null, now: clock })).code, 'state_unavailable');
  assert.deepEqual([seal().ok, keepForm(state, journal, form, { requestId: null, now: clock }).repeated], [true, true]);
});

test('a seal that is recorded is answered like that, also when its reservation cannot be written, and also a second time', (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const { object, path } = addObject(state, journal, planOf('a', { bytes: 3 }), { now: clock });
  writeFileSync(path, '1234567890');
  const isSealed = (file) => String(file).endsWith('.sealed');
  const first = withDisk('writeFileSync', atFirst(isSealed, failing('ENOSPC')), () => sealObject(state, journal, object, { now: clock }));
  assert.deepEqual([first.ok, first.bytes, first.exceeded], [true, 10, true]);
  assert.deepEqual(spaceOf(state, key).task, { bytes: 10, entries: 1 }, 'the real size counts already');
  const { records } = journal.look();
  assert.deepEqual(sealObject(state, journal, object, { now: clock }), first);
  assert.equal(journal.look().records.length, records.length);
  assert.equal(rebuildSpace(state, { isStopped: () => false }).corrected, 1);
  assert.deepEqual(spaceOf(state, key).finished, { bytes: 10, entries: 1 });
});

test('lasting material is flushed with all its folders before its seal is recorded, other material is not', (t) => {
  const state = stateOf(t);
  const { journal } = taskIn(state);
  for (const [kind, isLasting] of [['recovery', true], ['exchange', true], ['changeset', false], ['run', false]]) {
    const { object, path } = addObject(state, journal, planOf(`deep/${kind}`, { shape: 'tree', class: kind, bytes: 1000, entries: 10 }), { now: clock });
    mkdirSync(join(path, 'sub'));
    writeFileSync(join(path, 'sub', 'file'), 'x');
    const [open, flushed] = [new Map(), []];
    const answer = withDisk('openSync', (call, name) => { const fd = call(); open.set(fd, String(name)); return fd; }, () =>
      withDisk('fsyncSync', (call, fd) => { flushed.push(open.get(fd)); return call(); }, () => sealObject(state, journal, object, { now: clock })));
    assert.equal(answer.ok, true, kind);
    const record = flushed.findIndex((name) => name.includes('.tmp'));
    const material = [path, join(path, 'sub'), join(path, 'sub', 'file'), dirname(path), dirname(dirname(path))];
    for (const name of material) assert.equal(flushed.slice(0, record).includes(name), isLasting, `${kind} ${name}`);
  }
  const { object, path } = addObject(state, journal, planOf('last', { class: 'recovery' }), { now: clock });
  writeFileSync(path, 'x');
  assert.equal(withDisk('fsyncSync', atFirst(() => true, failing('EIO')), () => sealObject(state, journal, object, { now: clock })).code, 'object_unproven');
  assert.equal(statesIn(journal).at(-1), 'created');
});

test('a file that grows, shrinks or is swapped while it is read gives no digest', (t) => {
  const base = makeTempDir(t);
  const file = join(base, 'file');
  const changes = {
    grows: ['readSync', () => appendFileSync(file, 'x')], shrinks: ['fstatSync', () => truncateSync(file, 10)],
    swapped: ['openSync', () => { renameSync(file, `${file}-old`); writeFileSync(file, 'y'.repeat(1000)); }], folder: ['openSync', () => { unlinkSync(file); mkdirSync(file); }],
  };
  for (const [name, [step, change]] of Object.entries(changes)) {
    if (existsSync(file) && name === 'folder') unlinkSync(file);
    writeFileSync(file, 'y'.repeat(1000));
    const act = () => fingerprintOf(file);
    assert.throws(() => withDisk(step, atFirst((path) => step !== 'openSync' || String(path) === file, (call) => { change(); return call(); }), act), { code: 'ECHANGED' }, name);
  }
  rmdirSync(file);
  // The file grows after exactly its known size was read.
  writeFileSync(file, 'y'.repeat(1000));
  const later = atFirst(() => true, (call) => { const read = call(); appendFileSync(file, 'x'); return read; });
  assert.throws(() => withDisk('readSync', later, () => fingerprintOf(file)), { code: 'ECHANGED' });
});

test('measuring closes everything that it opens, also after an error, and flushes only on demand', (t) => {
  const base = makeTempDir(t);
  mkdirSync(join(base, 'sub'));
  for (const name of ['a', 'sub/b']) writeFileSync(join(base, name), 'x');
  const openAfter = (act) => {
    const open = new Set();
    const folders = (call) => {
      const folder = call();
      open.add(folder);
      const close = folder.closeSync.bind(folder);
      folder.closeSync = () => { open.delete(folder); close(); };
      return folder;
    };
    withDisk('opendirSync', folders, () => withDisk('openSync', (call) => { const fd = call(); open.add(fd); return fd; }, () => withDisk('closeSync', (call, fd) => { open.delete(fd); return call(); }, act)));
    return open.size;
  };
  assert.equal(openAfter(() => sizeOf(base)), 0);
  assert.equal(openAfter(() => assert.throws(() => sizeOf(base, 2), { code: 'ETOOMANY' })), 0);
  for (const flush of [false, true]) assert.equal(openAfter(() => fingerprintOf(base, { flush })), 0);
  assert.equal(openAfter(() => assert.throws(() => withDisk('fsyncSync', failing('EIO'), () => fingerprintOf(base, { flush: true })), { code: 'EIO' })), 0);
  assert.equal(withDisk('fsyncSync', failing('EIO'), () => fingerprintOf(base)).entries, 4);
});

test('giving space back that another program just gave back is no error, and any other failure is one', (t) => {
  const state = stateOf(t);
  const reservation = { task: 'a'.repeat(64), object: 'b'.repeat(16), bytes: 1, entries: 1, stage: 'reserved' };
  note(state, reservation);
  assert.throws(() => withDisk('unlinkSync', failing('EIO'), () => giveBack(state, reservation)), { code: 'EIO' });
  withDisk('unlinkSync', atFirst(() => true, (call) => { call(); return call(); }), () => giveBack(state, reservation));
  assert.deepEqual(reservationsIn(state), []);
});

test('at the limit of request ids a repeated request is still answered, and a file that is being written does not count', (t) => {
  const state = stateOf(t);
  const limits = limitsWith({ requests: 1 });
  const form = formFor(state);
  const keep = () => keepForm(state, openJournal(state, form.task.key), form, { requestId: 'one', limits, now: clock });
  let other = null;
  const folder = join(state.folder, 'requests');
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, '.x.tmp'), '');
  const answer = withDisk('readdirSync', atFirst((path) => path === folder, (call) => { other = keep(); return call(); }), keep);
  assert.deepEqual([other.ok, other.repeated, answer.ok, answer.repeated], [true, false, true, true]);
});

test('a request id serves another request when its first one was refused, and a passing error does not use it up', (t) => {
  const state = stateOf(t);
  const submit = (id, requestId, limits, text = 'x') => {
    const form = formFor(state, { task: { id }, text });
    return keepForm(state, openJournal(state, form.task.key, { limits }), form, { requestId, limits, now: clock });
  };
  assert.equal(submit('task-1', null, limitsWith({})).ok, true);
  for (const limits of [limitsWith({ tasks: 1 }), limitsWith({ journal: { records: 1, bytes: 1_000_000 } })]) assert.equal(submit('task-2', 'one', limits).code, 'quota_exceeded');
  assert.equal(existsSync(join(state.folder, 'requests')), false);
  assert.equal(submit('task-2', 'one', limitsWith({}), 'another text').ok, true);
  const closed = withDisk('openSync', (call, path) => (isIn('/requests/')(path) ? failing('EMFILE')() : call()), () => submit('task-2', 'one', limitsWith({}), 'another text'));
  assert.equal(closed.code, 'state_unavailable');
});

test('a new task that finds the limit reached takes back its empty folder, but not one that another program has filled', (t) => {
  const refusedWith = (atRemoval) => {
    const state = stateOf(t);
    const [one, two] = ['task-1', 'task-2'].map((id) => formFor(state, { task: { id } }));
    const keep = (form, limits) => keepForm(state, openJournal(state, form.task.key, { limits }), form, { requestId: null, limits, now: clock });
    const own = join(state.folder, 'tasks', two.task.key);
    // The other task appears after the program looked at the limit and before it creates its own folder.
    const appears = atFirst((path) => path === own, (call) => {
      assert.equal(keep(one, limitsWith({})).ok, true);
      return call();
    });
    const removal = atFirst((path) => path === own, (call) => atRemoval(call, () => keep(two, limitsWith({}))));
    const answer = withDisk('rmdirSync', removal, () => withDisk('mkdirSync', appears, () => keep(two, limitsWith({ tasks: 1 }))));
    return { code: answer.code, records: openJournal(state, two.task.key).look().records.length, folders: readdirSync(join(state.folder, 'tasks')).length };
  };
  assert.deepEqual(refusedWith((call) => call()), { code: 'quota_exceeded', records: 0, folders: 1 });
  assert.deepEqual(refusedWith((call, other) => { assert.equal(other().ok, true); return call(); }), { code: 'quota_exceeded', records: 1, folders: 2 });
  assert.deepEqual(refusedWith(failing('EIO')), { code: 'state_unavailable', records: 0, folders: 2 });
});
