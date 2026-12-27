// SPDX-License-Identifier: Apache-2.0
/** @file Checks what a caller can rely on in the records of a task: repeated requests, limits, counts after a crash and the trust in old records. */

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openJournal } from '../../plugins/agy/scripts/lib/journal.mjs';
import { keepForm } from '../../plugins/agy/scripts/lib/prepared-form.mjs';
import { basisOf, mayUse } from '../../plugins/agy/scripts/lib/record-trust.mjs';
import { spaceOf } from '../../plugins/agy/scripts/lib/space.mjs';
import { addObject, rebuildSpace, sealObject } from '../../plugins/agy/scripts/lib/task-objects.mjs';
import { USER } from '../instance-stage.mjs';
import { clock, formFor, limitsWith, stateOf, taskIn, together } from '../records-stage.mjs';
import { nameOf } from './requirements.mjs';

const fileOf = (path, bytes, fields = {}) => ({ area: 'work', path, class: 'exchange', shape: 'file', bytes, entries: 1, ...fields });

test(nameOf('A8-15'), (t) => {
  const state = stateOf(t);
  const form = formFor(state);
  // The task and its attempt are what marks a request.
  const submit = () => keepForm(openJournal(state, form.task.key), formFor(state), { now: clock });
  const first = submit();
  assert.deepEqual([first.ok, first.repeated, first.form.digest], [true, false, form.digest]);
  const records = () => openJournal(state, form.task.key).look().records;
  const before = records();
  const second = submit();
  assert.deepEqual([second.ok, second.repeated, second.form], [true, true, first.form]);
  assert.deepEqual(records(), before);
  // A crash right after the folders of the task leaves no record; the repeated request then completes it.
  rmSync(join(state.folder, 'tasks', form.task.key, 'journal', '000001.json'));
  assert.deepEqual([submit().ok, records().length], [true, 1]);
});

test(nameOf('A8-16'), (t) => {
  const state = stateOf(t);
  const submit = (fields) => {
    const form = formFor(state, fields);
    return keepForm(openJournal(state, form.task.key), form, { now: clock });
  };
  assert.equal(submit().ok, true);
  const before = readdirSync(state.folder, { recursive: true }).length;
  for (const fields of [{ text: 'Another text.' }, { rights: { write: ['src/'] } }, { rights: { read: ['./'] } }, { context: 'c' }, { options: { effort: 'high' } }, { limits: { seconds: 5 } }]) {
    assert.equal(submit(fields).code, 'request_conflict', JSON.stringify(fields));
  }
  assert.equal(readdirSync(state.folder, { recursive: true }).length, before, 'a refused request leaves nothing');
  assert.equal(submit({ task: { id: 'task-2' }, text: 'Another text.' }).ok, true);
});

test(nameOf('A9-10'), (t) => {
  const state = stateOf(t);
  const limits = limitsWith({ task: { bytes: 1000, entries: 100 }, installation: { bytes: 2000, entries: 200 } });
  const { journal, key } = taskIn(state, { limits });
  const add = (path, bytes) => addObject(state, journal, fileOf(path, bytes), { limits, now: clock });
  const [half, nearly, full] = [add('a', 500), add('b', 300), add('c', 200)];
  assert.deepEqual([half.ok, half.hints], [true, []]);
  assert.deepEqual([nearly.ok, nearly.hints], [true, ['task']]);
  assert.deepEqual([full.ok, full.hints], [true, ['task']]);
  appendFileSync(half.path, 'kept');
  assert.equal(add('d', 1).code, 'quota_exceeded');
  assert.ok([half, nearly, full].every(({ path }) => existsSync(path)), 'a reached limit deletes nothing');
  assert.equal(readFileSync(half.path, 'utf8'), 'kept');
  assert.deepEqual(spaceOf(state, key, { limits }).task, { bytes: 1000, entries: 3 });
});

test(nameOf('A9-11'), async (t) => {
  const state = stateOf(t);
  const limits = limitsWith({ task: { bytes: 900, entries: 7 }, installation: { bytes: 5000, entries: 12 } });
  const tasks = ['task-1', 'task-2'].map((id) => taskIn(state, { fields: { task: { id } }, limits }));
  const answers = (await together(['a', 'b', 'c', 'd'].map((name, index) => ({ act: 'objects', state, form: tasks[index % 2].form, limits, count: 6, name })))).flat();
  const won = answers.filter(({ ok }) => ok);
  assert.ok(won.length > 0 && won.length <= 12, `${won.length} objects`);
  assert.deepEqual([...new Set(answers.filter(({ ok }) => !ok).map(({ code }) => code))], ['quota_exceeded']);
  assert.deepEqual(spaceOf(state, null, { limits }).installation, { bytes: won.length * 100, entries: won.length });
  for (const { key } of tasks) assert.ok(spaceOf(state, key, { limits }).task.entries <= 7);
  // The journal of another task takes objects until it is full, and still has room to close every one of them.
  const small = limitsWith({ journal: { records: 20, bytes: 1_000_000 } });
  const { journal, form, key } = taskIn(state, { fields: { task: { id: 'task-3' } }, limits: small });
  const added = Array.from({ length: 12 }, (_, index) => addObject(state, journal, fileOf(`o-${index}`, 1), { limits: small, now: clock }));
  assert.equal(added.at(-1).code, 'quota_exceeded');
  const open = added.filter(({ ok }) => ok);
  assert.ok(open.length >= 5, `${open.length} objects`);
  for (const { object } of open) assert.equal(sealObject(state, journal, object, { now: clock }).ok, true, object);
  assert.equal(journal.append(() => ({ record: { kind: 'cancel', form: form.digest, task: key, attempt: 1, at: clock() } })).ok, true);
  assert.ok(journal.look().records.length <= 20);
});

test(nameOf('A9-19'), (t) => {
  const state = stateOf(t);
  const { journal, key } = taskIn(state);
  const [sealed, open] = ['sealed', 'open'].map((path) => addObject(state, journal, fileOf(path, 1000), { now: clock }));
  appendFileSync(sealed.path, '12345');
  assert.equal(sealObject(state, journal, sealed.object, { now: clock }).bytes, 5);
  appendFileSync(open.path, '1234567');
  // A registration that never became an object, as a crash leaves it.
  const lost = { kind: 'object_registered', at: clock(), object: 'f'.repeat(16), ...fileOf('lost', 1000) };
  assert.equal(journal.append(() => ({ record: lost })).ok, true);
  const alive = taskIn(state, { fields: { task: { id: 'task-2' } } });
  assert.equal(addObject(state, alive.journal, fileOf('alive', 300), { now: clock }).ok, true);
  rmSync(join(state.folder, 'space'), { recursive: true });
  assert.equal(rebuildSpace(state, { isStopped: (task) => task === key }).ok, true);
  assert.deepEqual(spaceOf(state, key).task, { bytes: 12, entries: 2 }, 'the real sizes of the stopped task');
  assert.deepEqual(spaceOf(state, alive.key).task, { bytes: 300, entries: 1 }, 'the upper size of a task that may still write');
  assert.deepEqual(spaceOf(state, key).installation, { bytes: 312, entries: 3 });
});

test(nameOf('J6-08'), (t) => {
  const state = stateOf(t);
  const { journal, form } = taskIn(state, { now: Date.now });
  // A later program of the component knows the records only from the disk.
  const { look } = openJournal(state, form.task.key);
  const written = look().records[0].at;
  const basis = (protectedSince, now = Date.now()) => basisOf({ look: look(), held: null, protectedSince, user: USER, now });
  assert.equal(basis(written - 5000), 'protected', 'the protection came first');
  assert.equal(basis(null), 'unprotected');
  const late = basis(written + 1);
  assert.equal(late, 'unprotected', 'the protection came after the record');
  for (const use of ['resume_write', 'import', 'release']) assert.equal(mayUse(use, late).code, 'state_integrity_unproven', use);
  assert.deepEqual(mayUse('read_result', late), { ok: true, verified: false });
  // A record that names a later time than its file has gains nothing by it.
  const claimed = { kind: 'receipt', form: form.digest, action: 'run', at: written + 60_000 };
  const other = taskIn(state, { fields: { task: { id: 'task-2' } }, now: () => written + 60_000 });
  assert.equal(other.journal.append(() => ({ record: { ...claimed, form: other.form.digest } })).ok, true);
  assert.equal(basisOf({ look: openJournal(state, other.key).look(), held: null, protectedSince: written + 30_000, user: USER, now: written + 90_000 }), 'unprotected');
  assert.equal(journal.look().foreign, 0);
});
