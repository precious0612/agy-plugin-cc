// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a journal loses no record when several programs write, and that it finds every record that was changed, removed, taken back or damaged. */

import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalJson, digestOf } from '../plugins/agy/scripts/lib/canonical.mjs';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { keepForm } from '../plugins/agy/scripts/lib/prepared-form.mjs';
import { EMPTY_HEAD, headOf } from '../plugins/agy/scripts/lib/record-chain.mjs';
import { mayRelease } from '../plugins/agy/scripts/lib/release-rule.mjs';
import { isSealedForm } from '../plugins/agy/scripts/lib/submission.mjs';
import { CLASSES, areaFolder, journalFolder, objectPlace } from '../plugins/agy/scripts/lib/task-places.mjs';
import { CLOSING_BYTES, emptyView, follow, hasRoom, isTaskRecord, owed } from '../plugins/agy/scripts/lib/task-records.mjs';
import { NOW, approvalOf, cancelOf, momentOf, noticeFor, startOf } from './authorization-stage.mjs';
import { forAll } from './generators.mjs';
import { atFirst, clock, formFor, limitsWith, stateOf, taskIn, together, withDisk } from './records-stage.mjs';

const folderOf = (state, key) => join(state.folder, 'tasks', key, 'journal');
const receipt = (form, action, at = NOW) => ({ kind: 'receipt', form: form.digest, action, at });
const add = (journal, record) => journal.append(() => ({ record }));
const entry = (previous, record, version = 1) => `${canonicalJson({ version, previous, record })}\n`;
const registered = (object, path, fields = {}) => ({ kind: 'object_registered', at: NOW, object, class: 'run', path, shape: 'file', bytes: 10, entries: 1, needs: [], ...fields });
const idOf = (number) => number.toString(16).padStart(16, '0');

// Writes a record as another program of the same user could: in the right form and with the right link.
const forge = (state, key, record) => {
  const { records, head } = openJournal(state, key).look();
  writeFileSync(join(folderOf(state, key), `${String(records.length + 1).padStart(6, '0')}.json`), entry(head, record), { mode: 0o600 });
};

test('nothing is created before the first record, and then only private folders and files', (t) => {
  const state = stateOf(t);
  const form = formFor(state);
  const journal = openJournal(state, form.task.key);
  assert.deepEqual([journal.look().records, journal.look().head, journal.look().folders], [[], EMPTY_HEAD, []]);
  assert.deepEqual(journal.append(() => ({ ok: false, code: 'no' })), { ok: false, code: 'no' });
  assert.equal(existsSync(join(state.folder, 'tasks')), false);
  assert.equal(keepForm(journal, form, { now: clock }).ok, true);
  const folder = folderOf(state, form.task.key);
  assert.deepEqual(readdirSync(folder), ['000001.json']);
  assert.deepEqual([statSync(join(state.folder, 'tasks')), statSync(join(folder, '..')), statSync(folder), statSync(join(folder, '000001.json'))].map(({ mode }) => mode & 0o777), [0o700, 0o700, 0o700, 0o600]);
  const look = journal.look();
  assert.deepEqual([look.records.length, look.head === headOf(look.records), look.trusted, look.foreign, look.compared], [1, true, new Set([0]), 0, 1]);
});

test('programs that write at the same moment lose no record and share no number', async (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  const answers = await together(['a', 'b', 'c', 'd'].map((name) => ({ act: 'records', state, form, count: 12, name })));
  assert.ok(answers.flat().every(({ ok }) => ok));
  const numbers = answers.flat().map(({ number }) => number).sort((one, two) => one - two);
  assert.deepEqual(numbers, Array.from({ length: 48 }, (_, index) => index + 2));
  const look = journal.look();
  assert.deepEqual([look.records.length, look.foreign, look.trusted], [49, 48, new Set([0])]);
  for (const name of ['a', 'b', 'c', 'd']) {
    const own = look.records.flatMap(({ action }) => (action?.startsWith(`${name}_`) ? [action] : []));
    assert.deepEqual(own, Array.from({ length: 12 }, (_, index) => `${name}_${index}`), 'each program finds its records in its order');
  }
  assert.deepEqual(readdirSync(folderOf(state, key)).filter((name) => name.startsWith('.')), []);
});

test('of several programs that decide on the same state only one adds its record', async (t) => {
  const state = stateOf(t);
  const { form, journal } = taskIn(state);
  const answers = (await together(Array.from({ length: 5 }, () => ({ act: 'same', state, form, count: 1, name: 'x' })))).flat();
  assert.equal(answers.filter(({ ok }) => ok).length, 1);
  assert.deepEqual(answers.filter(({ ok }) => !ok).map(({ code }) => code), Array(4).fill('seen'));
  assert.equal(journal.look().records.length, 2);
});

test('of several programs that send the same new request only one records it', async (t) => {
  const state = stateOf(t);
  const form = formFor(state);
  const answers = (await together(Array.from({ length: 5 }, () => ({ act: 'form', state, form, count: 1, name: 'x' })))).flat();
  assert.deepEqual(answers.map(({ ok }) => ok), Array(5).fill(true));
  assert.equal(answers.filter(({ repeated }) => !repeated).length, 1);
  assert.equal(openJournal(state, form.task.key).look().records.length, 1);
});

const DAMAGES = {
  changed: (path) => writeFileSync(path, readFileSync(path, 'utf8').replace(/"at":(\d)/, (_, digit) => `"at":${digit === '1' ? 2 : 1}`)),
  removed: (path) => unlinkSync(path),
  emptied: (path) => writeFileSync(path, ''),
  halved: (path) => writeFileSync(path, readFileSync(path).subarray(0, 40)),
  extended: (path) => writeFileSync(path, readFileSync(path, 'utf8').replace(/\}\n$/, ',"x":1}\n')),
  linked: (path) => {
    copyFileSync(path, `${path}.copy`);
    unlinkSync(path);
    symlinkSync(`${path}.copy`, path);
  },
  replaced: (path) => {
    unlinkSync(path);
    mkdirSync(path);
  },
};

test('every damage to any record is found, also by a program that never saw it before', (t) => {
  const state = stateOf(t);
  for (const [index, [name, damage]] of Object.entries(DAMAGES).entries()) {
    for (const at of [1, 2, 3]) {
      const { journal, form, key } = taskIn(state, { fields: { task: { id: `task-${index}-${at}` } } });
      for (const action of ['one', 'two', 'three']) assert.equal(add(journal, receipt(form, action)).ok, true);
      damage(join(folderOf(state, key), `00000${at}.json`));
      for (const witness of [journal, openJournal(state, key)]) assert.equal(witness.look().code, 'state_integrity_unproven', `${name} at ${at}`);
      assert.equal(add(journal, receipt(form, 'four')).code, 'state_integrity_unproven', `${name} at ${at}`);
    }
  }
});

test('what only the memory of a running program can find: a rebuilt chain and records that were taken back', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  for (const action of ['one', 'two']) add(journal, receipt(form, action));
  const folder = folderOf(state, key);
  const fresh = () => openJournal(state, key).look();
  const texts = readdirSync(folder).sort().map((name) => [join(folder, name), readFileSync(join(folder, name), 'utf8')]);
  unlinkSync(join(folder, '000003.json'));
  assert.equal(journal.look().reason, 'Records were taken back.');
  assert.deepEqual([fresh().ok, fresh().records.length, fresh().compared], [true, 2, 0], 'without a memory the shorter chain looks whole, and the answer says that nothing was compared');
  forge(state, key, receipt(form, 'other'));
  assert.equal(journal.look().reason, 'An earlier record was changed.');
  assert.deepEqual([fresh().ok, fresh().foreign], [true, 3]);
  forge(state, key, receipt(form, 'more'));
  assert.equal(journal.look().code, 'state_integrity_unproven', 'a longer chain does not hide the change');
  for (const [path, text] of texts) writeFileSync(path, text);
  unlinkSync(join(folder, '000004.json'));
  assert.equal(journal.look().ok, true, 'exactly the seen records are whole again');
  rmSync(join(state.folder, 'tasks'), { recursive: true });
  assert.equal(journal.look().code, 'state_integrity_unproven');
  assert.equal(add(journal, receipt(form, 'one')).code, 'state_integrity_unproven');
});

test('records that a program only saw bind it like its own', (t) => {
  const state = stateOf(t);
  const { form, key, journal } = taskIn(state);
  const watcher = openJournal(state, key);
  add(journal, receipt(form, 'one'));
  assert.deepEqual([watcher.look().foreign, watcher.look().compared], [2, 2]);
  unlinkSync(join(folderOf(state, key), '000002.json'));
  assert.equal(watcher.look().code, 'state_integrity_unproven');
});

test('a forged record is counted as foreign and opens nothing, but it can hold back', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state, { fields: { rights: { write: ['src/'] } } });
  const release = () => {
    const look = journal.look();
    return look.ok ? mayRelease(form, 'run', look, momentOf()) : look;
  };
  forge(state, key, noticeFor(form));
  forge(state, key, approvalOf(form));
  assert.deepEqual([journal.look().foreign, journal.look().trusted], [2, new Set([0])]);
  assert.equal(release().code, 'approval_required');
  // An own approval after a forged notice came before every notice that counts.
  assert.equal(add(journal, approvalOf(form)).ok, true);
  assert.equal(release().code, 'approval_required');
  assert.equal(add(journal, noticeFor(form)).ok, true);
  assert.equal(release().reason, 'No complete notice of this action came before the approval.');
  forge(state, key, approvalOf(form));
  assert.equal(release().code, 'approval_required', 'a forged approval after the own notice');
  assert.equal(add(journal, approvalOf(form)).ok, true);
  assert.deepEqual(release(), { ok: true });
  forge(state, key, cancelOf(form));
  assert.equal(release().code, 'cancelled');
});

test('only one program can start an attempt, because a start is a record like any other', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  const second = openJournal(state, key);
  const start = (from) => from.append((look) => {
    const answer = mayRelease(form, 'run', { ...look, trusted: new Set(look.records.keys()) }, momentOf());
    return answer.ok ? { record: startOf(form) } : answer;
  });
  add(journal, noticeFor(form));
  assert.deepEqual([start(journal).ok, start(second).code, start(journal).code], [true, 'already_released', 'already_released']);
});

test('something else among the records, a gap or a name of another form is damage; an unfinished file is none', (t) => {
  const state = stateOf(t);
  const strange = ['note.txt', '000004.json', '2.json', '0000002.json', '000002.json.bak'];
  for (const [index, name] of strange.entries()) {
    const { journal, key } = taskIn(state, { fields: { task: { id: `task-${index}` } } });
    writeFileSync(join(folderOf(state, key), name), entry(EMPTY_HEAD, {}), { mode: 0o600 });
    assert.equal(journal.look().code, 'state_integrity_unproven', name);
  }
  const { journal, form, key } = taskIn(state, { fields: { task: { id: 'whole' } } });
  writeFileSync(join(folderOf(state, key), '.000002.json.1-00000000.tmp'), '{', { mode: 0o600 });
  assert.equal(add(journal, receipt(form, 'one')).number, 2);
});

test('a record of another form is no record, even when it is linked correctly', (t) => {
  const state = stateOf(t);
  const form = formFor(state);
  const foreign = formFor(state, { task: { id: 'task-2' } });
  const prepared = { kind: 'prepared', at: NOW, sealed: form };
  const { digest, ...content } = form;
  const wrongFirst = [
    receipt(form, 'one'), registered(idOf(1), 'a'), { ...prepared, sealed: foreign }, { ...prepared, sealed: { ...form, caller: 'other' } }, { ...prepared, sealed: content }, { ...prepared, sealed: null }, { ...prepared, extra: 1 }, { kind: 'prepared', sealed: form }, { ...prepared, at: -1 }, null, [], 'x',
  ];
  for (const [index, record] of wrongFirst.entries()) {
    const other = stateOf(t);
    const folder = folderOf(other, form.task.key);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, '000001.json'), entry(EMPTY_HEAD, record), { mode: 0o600 });
    assert.equal(openJournal(other, form.task.key).look().code, 'state_integrity_unproven', `${index}: ${JSON.stringify(record)?.slice(0, 80)}`);
  }
  const folder = folderOf(state, form.task.key);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const text of [entry(EMPTY_HEAD, prepared, 2), entry('0', prepared), entry(null, prepared), canonicalJson({ version: 1, record: prepared })]) {
    writeFileSync(join(folder, '000001.json'), text, { mode: 0o600 });
    assert.equal(openJournal(state, form.task.key).look().code, 'state_integrity_unproven', text.slice(0, 60));
  }
  assert.throws(() => openJournal(state, foreign.task.key).append(() => ({ record: { kind: 'other' } })), TypeError);
});

test('a sealed form that was read from a file is whole only with every field in its form', (t) => {
  const state = stateOf(t);
  const form = formFor(state, { context: 'c', limits: { seconds: 5 }, options: { model: 'model-a' }, require: ['confined'] });
  assert.equal(isSealedForm(JSON.parse(JSON.stringify(form))), true);
  const listing = formFor(state, { rights: { commands: true }, commands: ['npm test', 'npm test'] });
  for (const one of [formFor(state), formFor(state, { template: 'review', text: '' }), formFor(state, { changes: { base: 'feature/ä' } }), listing]) assert.equal(isSealedForm(one), true);
  for (const value of [null, [], 'x', {}, { ...form, extra: 1 }, { ...form, digest: 'a'.repeat(64) }]) assert.equal(isSealedForm(value), false, JSON.stringify(value)?.slice(0, 80));
  // WHY: whoever can write a record can also compute the digest that fits it, so each field must be found by its own form.
  const digested = ({ digest, ...content }) => ({ ...content, digest: digestOf(content) });
  assert.equal(isSealedForm(digested(form)), true);
  const { text } = form.input;
  const wrong = {
    protocol: [2, '1', null], operation: ['import', null], instance: [1, null], caller: [['user-1'], null], workspace: [null, 7],
    task: [null, 'task-1', { ...form.task, id: 'task-2' }, { ...form.task, id: '../x' }, { ...form.task, attempt: 0 }, { ...form.task, attempt: '1' }, { ...form.task, extra: 1 }, { ...form.task, key: 'a'.repeat(64) }],
    // The last list has the right form, but the form of the task has no right to commands.
    commands: [null, 'npm test', [1], [''], ['a\nb'], Array(6).fill('x'), ['npm test']],
    effective: [null, {}, { ...form.effective, commands: 'yes' }, { ...form.effective, read: ['/etc'] }], named: [null, 'dist/', ['./'], ['../x'], [1]], omitted: [null, ['all'], 'read'], needsApproval: [null, [1], {}],
    require: [null, [1], 'confined'], options: [null, [], { model: 1 }], limits: [null, [], { seconds: '5' }, { minutes: 5 }], resume: ['job', {}, 1, { attempt: 1 }, { attempt: 1, conversation: '--x' }, { attempt: 1, conversation: '../x' }, { attempt: 0, conversation: 'c' }, { attempt: 1, conversation: 'c', x: 1 }, { attempt: 1, conversation: 'c' }],
    template: ['task', 1, {}], changes: ['auto', {}, { scope: 'auto' }, { scope: 'all', base: null }, { scope: 'auto', base: '--output=x' }, { scope: 'auto', base: 1 }, { scope: 'auto', base: null, x: 1 }],
    input: [
      null, {}, { text }, { text, context: null }, ...[{ text: null }, { x: 1 }, { context: 'c' }, { outputSchema: {} }, ...[{ bytes: -1 }, { bytes: 1.5 }, { sha256: [text.sha256] }, { sha256: { toString: 1, valueOf: 1 } }, { sha256: 'A'.repeat(64) }, { x: 1 }].map((part) => ({ text: { ...text, ...part } }))].map((part) => ({ text, context: null, outputSchema: null, ...part })),
    ],
  };
  assert.deepEqual(Object.keys(wrong).sort(), Object.keys(form).filter((name) => name !== 'digest').sort());
  for (const [name, values] of Object.entries(wrong)) for (const value of values) assert.equal(isSealedForm(digested({ ...form, [name]: value })), false, `${name}: ${JSON.stringify(value)}`);
});

test('a record with one unfit field is no record', () => {
  const [object, digest] = [idOf(1), 'a'.repeat(64)];
  const whole = [
    noticeFor({ digest }), receipt({ digest }, 'run'), approvalOf({ digest }), { kind: 'release', form: digest, task: digest, attempt: 1, action: 'run', at: 1 }, { kind: 'cancel', form: digest, task: digest, attempt: 1, at: 1 },
    registered(object, 'a'), { kind: 'object_created', at: 1, object, dev: '1', ino: '2' }, { kind: 'object_sealed', at: 1, object, bytes: 1, entries: 1, taken: 1, digest }, { kind: 'object_withdrawn', at: 1, object },
  ];
  for (const record of whole) {
    assert.equal(isTaskRecord(record), true, record.kind);
    for (const name of Object.keys(record)) {
      const { [name]: value, ...rest } = record;
      for (const unfit of [undefined, null, '', -1, 1.5, 'Not Valid', [value], { x: 'y' }]) assert.equal(isTaskRecord({ ...record, [name]: unfit }), false, `${record.kind} ${name}: ${JSON.stringify(unfit)}`);
      if (typeof value === 'number') assert.equal(isTaskRecord({ ...record, [name]: String(value) }), false, `${record.kind} ${name} as text`);
      assert.equal(isTaskRecord(rest), false, `${record.kind} without ${name}`);
    }
    assert.equal(isTaskRecord({ ...record, extra: 1 }), false);
  }
  assert.equal(isTaskRecord({ kind: 'cancel', form: digest, task: digest, attempt: 0, at: 1 }), false, 'the first attempt is 1');
});

test('an object goes one way: registered, created, sealed; or withdrawn before it exists', (t) => {
  const state = stateOf(t);
  const { form } = taskIn(state);
  const start = follow(emptyView(form.task.key), { kind: 'prepared', at: NOW, sealed: form }).view;
  const steps = {
    registered: registered(idOf(1), 'a/b'),
    created: { kind: 'object_created', at: NOW, object: idOf(1), dev: '1', ino: '18446744073709551615' },
    sealed: { kind: 'object_sealed', at: NOW, object: idOf(1), bytes: 3, entries: 1, taken: 3, digest: 'a'.repeat(64) },
    withdrawn: { kind: 'object_withdrawn', at: NOW, object: idOf(1) },
  };
  for (const record of Object.values(steps)) assert.equal(isTaskRecord(record), true, record.kind);
  const allowed = new Set(['', 'registered', 'registered created', 'registered withdrawn', 'registered created sealed']);
  const names = Object.keys(steps);
  const paths = [[], ...names.map((one) => [one]), ...names.flatMap((one) => names.map((two) => [one, two])), ...names.flatMap((one) => names.flatMap((two) => names.map((three) => [one, two, three]))), ...names.map((last) => ['registered', 'created', 'sealed', last])];
  for (const path of paths) {
    const end = path.reduce((view, name) => (view === null ? null : follow(view, steps[name]).view ?? null), start);
    assert.equal(end !== null, allowed.has(path.join(' ')), path.join(' '));
    if (end) assert.equal(owed(end), 1 + ({ registered: 2, 'registered created': 1 }[path.join(' ')] ?? 0));
  }
});

test('two objects never share a place, and the kind of an object decides its folder', (t) => {
  const state = stateOf(t);
  const { journal } = taskIn(state);
  assert.equal(add(journal, registered(idOf(1), 'run/a')).ok, true);
  for (const path of ['run/a', 'run', 'run/a/b']) assert.equal(add(journal, registered(idOf(2), path)).code, 'record_conflict', path);
  assert.equal(add(journal, registered(idOf(1), 'other')).code, 'record_conflict', 'the id is taken');
  assert.equal(add(journal, registered(idOf(2), 'run/a', { class: 'copy' })).code, 'record_conflict', 'two kinds that share a folder');
  for (const [index, fields] of [['run/ab', {}], ['run/a', { class: 'exchange' }], ['journal', {}]].entries()) assert.equal(add(journal, registered(idOf(index + 3), fields[0], fields[1])).ok, true, fields[0]);
  // No kind leads among the records of the task or out of its two folders.
  const own = [areaFolder(state, journal.key, 'state'), areaFolder(state, journal.key, 'work')];
  for (const kind of CLASSES) {
    const place = objectPlace(state, journal.key, { class: kind, path: 'journal/x' });
    assert.ok(own.some((folder) => place.startsWith(`${folder}/`)) && !place.startsWith(`${journalFolder(state, journal.key)}/`), place);
  }
  // What an object cannot do without must be there.
  assert.equal(add(journal, registered(idOf(6), 'needy', { needs: [idOf(3), idOf(4)] })).ok, true);
  assert.equal(add(journal, registered(idOf(7), 'lost', { needs: [idOf(8)] })).code, 'record_conflict');
  assert.equal(isTaskRecord(registered(idOf(1), 'a', { needs: Array.from({ length: 16 }, (_, index) => idOf(index)) })), true);
  for (const needs of [undefined, 'x', [7], [idOf(1), idOf(1)], Array.from({ length: 17 }, (_, index) => idOf(index))]) assert.equal(isTaskRecord(registered(idOf(1), 'a', { needs })), false, JSON.stringify(needs));
  assert.equal(add(journal, { kind: 'object_withdrawn', at: NOW, object: idOf(1) }).ok, true);
  assert.equal(add(journal, registered(idOf(9), 'run/a')).ok, true, 'a withdrawn object leaves its place');
  for (const path of ['', '/a', 'a/', 'a//b', '../a', 'a/..', '.a', 'a/.b', 'A', 'a b', 'ä', 'a/b/c/d/e', 'a\n', 'a\\b', 'a.', `a/${'x'.repeat(65)}`]) assert.equal(isTaskRecord(registered(idOf(1), path)), false, JSON.stringify(path));
  for (const path of ['a', 'a-1_b.json', 'exchange/1/brief.txt', 'a/b/c/d']) assert.equal(isTaskRecord(registered(idOf(1), path)), true, path);
});

test('an attempt is cancelled once, and only one that was prepared', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  const cancel = { ...cancelOf(form), task: key };
  assert.equal(add(journal, { ...cancel, attempt: 2 }).code, 'record_conflict');
  assert.equal(add(journal, { ...cancel, task: 'a'.repeat(64) }).code, 'record_conflict');
  assert.equal(add(journal, { ...cancel, form: 'a'.repeat(64) }).code, 'record_conflict');
  assert.equal(add(journal, receipt({ digest: 'a'.repeat(64) }, 'x')).code, 'record_conflict');
  const second = formFor(state, { task: { id: 'task-1', attempt: 2 } });
  assert.equal(add(journal, { kind: 'prepared', at: NOW, sealed: second }).ok, true);
  assert.equal(add(journal, { kind: 'prepared', at: NOW, sealed: second }).code, 'record_conflict', 'the same form again');
  assert.equal(add(journal, { ...cancel, attempt: 2 }).code, 'record_conflict', 'the form of another attempt');
  assert.equal(add(journal, cancel).ok, true);
  assert.equal(add(journal, cancel).code, 'record_conflict');
  assert.equal(add(journal, { ...cancelOf(second), task: key }).ok, true);
});

test('a task takes one attempt after the other: with the next number, never beside a running one, and never twice for the same finished work', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  const keep = (fields, more) => { const { ok, code } = keepForm(journal, formFor(state, fields), { now: clock, ...more }); return ok ? 'ok' : code; };
  assert.equal(keep({ task: { id: 'TASK-1' } }), 'invalid_request', 'ids that differ only in letter case do not share a task');
  assert.equal(keep({ text: 'Another text.' }), 'request_conflict', 'another request for the same attempt');
  assert.equal(keep({ task: { id: 'task-1', attempt: 3 } }), 'record_conflict', 'a number was left out');
  const second = { task: { id: 'task-1', attempt: 2 } };
  const noted = (kind, more = {}) => add(journal, { kind, form: form.digest, task: key, attempt: 1, at: NOW, ...more });
  assert.equal(noted('release', { action: 'run' }).ok, true);
  assert.equal(keep(second), 'task_busy');
  assert.equal(noted('begun', { pid: 7, started: null }).ok, true);
  assert.equal(keep(second), 'task_busy');
  assert.equal(noted('ended', { outcome: 'completed', code: 'ok' }).ok, true);
  assert.equal(keep(second), 'already_answered');
  for (const other of [{ text: 'Another text.' }, { rights: { read: ['src/'] } }, { options: { model: 'model-a' } }, { context: 'c' }]) {
    const fresh = stateOf(t);
    const task = taskIn(fresh);
    const own = (kind, more = {}) => add(task.journal, { kind, form: task.form.digest, task: task.key, attempt: 1, at: NOW, ...more });
    for (const [kind, more] of [['release', { action: 'run' }], ['begun', { pid: 7, started: null }], ['ended', { outcome: 'completed', code: 'ok' }]]) assert.equal(own(kind, more).ok, true);
    assert.equal(keepForm(task.journal, formFor(fresh, { ...second, ...other }), { now: clock }).ok, true, JSON.stringify(other));
  }
});

test('an attempt that failed can be repeated with the same request', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  for (const [kind, more] of [['release', { action: 'run' }], ['begun', { pid: 7, started: null }], ['ended', { outcome: 'failed', code: 'network_error' }]]) assert.equal(add(journal, { kind, form: form.digest, task: key, attempt: 1, at: NOW, ...more }).ok, true);
  const kept = keepForm(journal, formFor(state, { task: { id: 'task-1', attempt: 2 } }), { now: clock });
  assert.deepEqual([kept.ok, kept.repeated, kept.form.input], [true, false, form.input]);
});

test('the number of tasks with records is limited, also for programs at the same moment, and a refused one leaves nothing', async (t) => {
  const state = stateOf(t);
  const limits = limitsWith({ tasks: 3 });
  const forms = Array.from({ length: 6 }, (_, index) => formFor(state, { task: { id: `task-${index}` } }));
  const answers = (await together(forms.map((form, index) => ({ act: 'form', state, form, count: 1, limits, name: String(index) })))).flat();
  const kept = answers.filter(({ ok }) => ok).length;
  assert.ok(kept <= 3, `${kept} tasks`);
  assert.ok(answers.every(({ ok, code }) => ok || code === 'quota_exceeded' || code === 'state_unavailable'));
  assert.equal(readdirSync(join(state.folder, 'tasks')).length, kept);
  for (const form of forms) if (readdirSync(join(state.folder, 'tasks')).length < 3) assert.equal(keepForm(openJournal(state, form.task.key, { limits }), form, { now: clock }).ok, true);
  const last = formFor(state, { task: { id: 'one-more' } });
  assert.equal(keepForm(openJournal(state, last.task.key, { limits }), last, { now: clock }).code, 'quota_exceeded');
  assert.equal(readdirSync(join(state.folder, 'tasks')).length, 3);
});

// Fills a journal at random until it refuses three times, closes everything in the most expensive way, and returns what it holds then.
const fillAndClose = (random, form, look, record) => {
  const most = Number.MAX_SAFE_INTEGER;
  const chosen = (number) => {
    const open = look().view.objects.find((one) => one.state === 'registered');
    if (open && random() < 0.3) return { kind: 'object_created', at: NOW, object: open.object, dev: '1', ino: '2' };
    return random() < 0.5 ? registered(idOf(number), `o-${number}`) : receipt(form, `a${number}`);
  };
  let refused = 0;
  for (let number = 0; refused < 3; number += 1) {
    const answer = record(chosen(number));
    if (!answer.ok) assert.equal(answer.code, 'quota_exceeded');
    refused += answer.ok ? 0 : 1;
  }
  const closing = look().view.objects.flatMap(({ object, state: at }) => [
    ...(at === 'registered' ? [{ kind: 'object_created', at: most, object, dev: '9'.repeat(20), ino: '9'.repeat(20) }] : []),
    { kind: 'object_sealed', at: most, object, bytes: most, entries: most, taken: most, digest: 'f'.repeat(64) },
  ]);
  for (const one of [...closing, { ...cancelOf(form), task: form.task.key }]) assert.equal(record(one).ok, true, one.kind);
  return look();
};

const someLimits = (random) => ({ records: 6 + Math.floor(random() * 40), bytes: 6000 + Math.floor(random() * 40_000) });

test('whatever is recorded, everything that is open can still be closed', (t) => {
  const state = stateOf(t);
  const form = formFor(state);
  const step = (before, record) => {
    const { view } = follow(before.view, record);
    return { records: before.records + 1, bytes: before.bytes + Buffer.byteLength(entry(EMPTY_HEAD, record)), view };
  };
  forAll(1500, 331, (random) => {
    const limits = someLimits(random);
    let now = step({ records: 0, bytes: 0, view: emptyView(form.task.key) }, { kind: 'prepared', at: NOW, sealed: form });
    const record = (one) => {
      const after = step(now, one);
      if (!hasRoom(now, after, limits)) return { ok: false, code: 'quota_exceeded' };
      now = after;
      return { ok: true };
    };
    const end = fillAndClose(random, form, () => now, record);
    assert.deepEqual([end.records <= limits.records, end.bytes <= limits.bytes, owed(end.view)], [true, true, 0]);
  });
  forAll(3, 332, (random, index) => {
    const journalLimits = someLimits(random);
    const { journal, form: own } = taskIn(state, { fields: { task: { id: `task-${index}` } }, limits: limitsWith({ journal: journalLimits }) });
    const end = fillAndClose(random, own, journal.look, (record) => add(journal, record));
    assert.deepEqual([end.records.length <= journalLimits.records, end.bytes <= journalLimits.bytes, owed(end.view)], [true, true, 0]);
  });
});

test('a journal is filled exactly to its limits, the owed records included', (t) => {
  const state = stateOf(t);
  const { form } = taskIn(state);
  const before = { records: 1, bytes: 500, view: follow(emptyView(form.task.key), { kind: 'prepared', at: NOW, sealed: form }).view };
  // One attempt that can still be cancelled, and one object with two steps to go.
  const after = { records: 2, bytes: 900, view: follow(before.view, registered(idOf(1), 'a')).view };
  assert.equal(owed(after.view), 3);
  const [records, bytes] = [2 + 3, 900 + 3 * CLOSING_BYTES];
  assert.equal(hasRoom(before, after, { records, bytes }), true);
  assert.equal(hasRoom(before, after, { records: records - 1, bytes }), false);
  assert.equal(hasRoom(before, after, { records, bytes: bytes - 1 }), false);
});

test('no closing record is larger than the room that is kept for it', () => {
  const most = Number.MAX_SAFE_INTEGER;
  const [object, digest] = ['f'.repeat(16), 'f'.repeat(64)];
  const closing = [
    { kind: 'object_created', at: most, object, dev: '9'.repeat(20), ino: '9'.repeat(20) }, { kind: 'object_sealed', at: most, object, bytes: most, entries: most, taken: most, digest },
    { kind: 'object_withdrawn', at: most, object }, { kind: 'cancel', form: digest, task: digest, attempt: most, at: most },
  ];
  for (const record of closing) assert.ok(isTaskRecord(record) && Buffer.byteLength(entry(digest, record)) <= CLOSING_BYTES, record.kind);
});

test('a limit that was lowered later still lets a task close what is open', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  add(journal, registered(idOf(1), 'a'));
  const later = openJournal(state, key, { limits: limitsWith({ journal: { records: 1, bytes: 1 } }) });
  assert.equal(add(later, receipt(form, 'x')).code, 'quota_exceeded');
  assert.equal(add(later, { kind: 'object_withdrawn', at: NOW, object: idOf(1) }).ok, true);
  assert.equal(add(later, { ...cancelOf(form), task: key }).ok, true);
});

test('a folder that others can enter or that cannot be written gives a refusal without a path', (t) => {
  const state = stateOf(t);
  const form = formFor(state);
  const keep = () => keepForm(openJournal(state, form.task.key), form, { now: clock });
  mkdirSync(join(state.folder, 'tasks'));
  chmodSync(join(state.folder, 'tasks'), 0o755);
  assert.equal(keep().code, 'state_unavailable');
  chmodSync(join(state.folder, 'tasks'), 0o700);
  // WHY: a closed folder would not stop an administrator, so the answer of the system is replaced.
  const closed = Object.assign(new Error(`EACCES: permission denied, mkdir '${state.folder}/tasks/x'`), { code: 'EACCES' });
  const refused = withDisk('mkdirSync', (call, path) => { if (path.endsWith(form.task.key)) throw closed; return call(); }, keep);
  assert.equal(refused.code, 'state_unavailable');
  assert.ok(!refused.reason.includes(state.folder), refused.reason);
  assert.equal(keep().ok, true);
});

test('a record of another program that came first is never trusted, although this program wanted its number', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  const other = openJournal(state, key);
  const race = atFirst(() => true, (call) => {
    assert.equal(add(other, approvalOf(form)).ok, true);
    return call();
  });
  assert.equal(withDisk('linkSync', race, () => add(journal, receipt(form, 'one'))).number, 3);
  assert.deepEqual([journal.look().trusted, journal.look().foreign], [new Set([0, 2]), 1]);
});

test('the id of a task belongs to one caller of one installation', (t) => {
  const [state, second] = [stateOf(t), stateOf(t)];
  const submit = (at, caller, text) => {
    const form = formFor(at, { text }, caller);
    return keepForm(openJournal(at, form.task.key), form, { now: clock });
  };
  assert.deepEqual([submit(state, 'user-1', 'a').ok, submit(state, 'user-2', 'b').ok, submit(second, 'user-1', 'c').ok], [true, true, true]);
  assert.equal(submit(state, 'user-2', 'c').code, 'request_conflict');
  assert.equal(new Set(readdirSync(join(state.folder, 'tasks')).concat(readdirSync(join(second.folder, 'tasks')))).size, 3);
});
