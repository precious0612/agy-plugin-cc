// SPDX-License-Identifier: Apache-2.0
/** @file Checks the records of a run, the message that hands over the right to start, the limits that an installation remembers, and a journal that goes on with the memory of another program. */

import assert from 'node:assert/strict';
import { readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLAIM_MS, GRANT_BYTES, isStale, presentProblem, readGrant, writeGrant } from '../plugins/agy/scripts/lib/grant.mjs';
import { areSealed } from '../plugins/agy/scripts/lib/submission.mjs';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { rememberLimits, rememberedLimits } from '../plugins/agy/scripts/lib/remembered-limits.mjs';
import { NO_RIGHTS } from '../plugins/agy/scripts/lib/rights.mjs';
import { rebuildSpace, addObject } from '../plugins/agy/scripts/lib/task-objects.mjs';
import { CLOSING_BYTES, OUTCOMES, emptyView, follow, isAtWork, isTaskRecord, owed } from '../plugins/agy/scripts/lib/task-records.mjs';
import { canonicalJson, digestOf } from '../plugins/agy/scripts/lib/canonical.mjs';
import { LIMITS } from '../plugins/agy/scripts/lib/space-rule.mjs';
import { NOW, cancelOf, startOf } from './authorization-stage.mjs';
import { forAll, randomString } from './generators.mjs';
import { clock, failing, formFor, stateOf, taskIn, withDisk } from './records-stage.mjs';

const DIGEST = 'a'.repeat(64);
const PROGRAM = Object.freeze({ path: '/x/agy', identity: Object.freeze({ size: 1, mtimeMs: 1.5, dev: 2, ino: 3 }) });

const stagesFor = (form) => {
  const attempt = { form: form.digest, task: form.task.key, attempt: form.task.attempt, at: NOW };
  return {
    released: startOf(form),
    begun: { kind: 'begun', ...attempt, pid: 7, started: 'Mon Dec 28 13:00:00 2026' },
    spawned: { kind: 'spawned', ...attempt, pid: 8, version: '1.6.4' },
    received: { kind: 'received', ...attempt, bytes: 5, digest: DIGEST },
    ended: { kind: 'ended', ...attempt, outcome: 'completed', code: 'ok' },
  };
};

test('a run goes one way, ends once from any stage after its begin, and is at work until then', (t) => {
  const form = formFor(stateOf(t));
  const steps = stagesFor(form);
  const start = follow(emptyView(form.task.key), { kind: 'prepared', at: NOW, sealed: form }).view;
  const names = Object.keys(steps);
  const ways = names.reduce((known) => [...known, ...known.flatMap((way) => names.map((name) => [...way, name]))], [[]]);
  const allowed = new Set(['', 'released', 'released begun', 'released begun ended', 'released begun spawned', 'released begun spawned ended', 'released begun spawned received', 'released begun spawned received ended']);
  // What the run itself still needs: a released one must be taken before it can end.
  const open = { '': 0, released: 2, begun: 1, spawned: 1, received: 1, ended: 0 };
  for (const way of new Map(ways.map((one) => [one.join(' '), one])).values()) {
    if (way.length > 4 && !allowed.has(way.slice(0, 4).join(' '))) continue;
    const end = way.reduce((view, name) => (view === null ? null : follow(view, steps[name]).view ?? null), start);
    assert.equal(end !== null, allowed.has(way.join(' ')), way.join(' '));
    if (end === null) continue;
    const isEnded = way.at(-1) === 'ended';
    const needed = open[way.at(-1) ?? ''];
    assert.deepEqual([isAtWork(end), owed(end)], [way.length > 0 && !isEnded, isEnded ? 0 : needed + 1], way.join(' '));
    // A cancel counts at every stage but the last, and it leaves the end of the run owed.
    const cancelled = follow(end, { ...cancelOf(form), task: form.task.key });
    assert.equal(cancelled.view === undefined, isEnded, way.join(' '));
    if (cancelled.view) assert.equal(owed(cancelled.view), needed);
    for (const name of names) assert.ok(follow(end, { ...steps[name], form: DIGEST }).problem, `${name} under another form`);
  }
  // Another action of the same attempt is no run.
  assert.deepEqual(follow(start, { ...steps.released, action: 'import' }).view.runs, []);
  for (const name of names) assert.ok(follow(start, { ...steps[name], attempt: 2 }).problem, `${name} of an attempt that was not prepared`);
});

test('a record of a run with one unfit field is none, and the last one always finds room', (t) => {
  const steps = stagesFor(formFor(stateOf(t)));
  for (const record of Object.values(steps)) {
    assert.equal(isTaskRecord(record), true, record.kind);
    for (const name of Object.keys(record)) {
      const { [name]: value, ...rest } = record;
      // A start time is any short text of the system, or null when that was not known.
      const texts = name === 'started' ? ['x'.repeat(101)] : [null, 'Not Valid'];
      for (const unfit of [undefined, '', -1, 1.5, [value], { x: 'y' }, ...texts]) assert.equal(isTaskRecord({ ...record, [name]: unfit }), false, `${record.kind} ${name}: ${JSON.stringify(unfit)}`);
      assert.equal(isTaskRecord(rest), false, `${record.kind} without ${name}`);
    }
  }
  for (const pid of [0, '7']) assert.equal(isTaskRecord({ ...steps.begun, pid }), false);
  assert.equal(isTaskRecord({ ...steps.begun, started: null }), true);
  for (const version of ['1.6', 'v1.6.4', '1.6.4\n', '1.6.4-x', '123456.0.0']) assert.equal(isTaskRecord({ ...steps.spawned, version }), false, version);
  for (const outcome of OUTCOMES) {
    const longest = { ...steps.ended, outcome, code: 'x'.repeat(64), attempt: Number.MAX_SAFE_INTEGER, at: Number.MAX_SAFE_INTEGER };
    assert.ok(isTaskRecord(longest) && Buffer.byteLength(canonicalJson({ version: 1, previous: DIGEST, record: longest })) < CLOSING_BYTES);
  }
});

test('a journal that is nearly full gives no right to start that it could not close', (t) => {
  const answers = [3, 4, 5, 6].map((records) => {
    const state = stateOf(t);
    const form = formFor(state);
    const journal = openJournal(state, form.task.key, { limits: { ...LIMITS, journal: { ...LIMITS.journal, records } } });
    const { released, begun, ended } = stagesFor(form);
    journal.append(() => ({ record: { kind: 'prepared', at: NOW, sealed: form } }));
    return [released, begun, ended].map((record) => journal.append(() => ({ record })).ok);
  });
  // One place stays free for a cancel.
  assert.deepEqual(answers, [[false, false, false], [false, false, false], [true, true, true], [true, true, true]]);
});

test('a journal goes on with the memory of another program, and sees what was changed or taken back before', (t) => {
  const state = stateOf(t);
  const { journal, form, key } = taskIn(state);
  journal.append(() => ({ record: startOf(form) }));
  const memory = journal.memory();
  assert.deepEqual([memory.count, memory.head], [2, journal.look().head]);
  const other = openJournal(state, key, { memory });
  const seen = other.look();
  assert.deepEqual([seen.ok, seen.compared, seen.trusted.size, seen.foreign], [true, 2, 0, 2]);
  assert.equal(other.append(() => ({ record: stagesFor(form).begun })).number, 3);
  assert.equal(journal.look().records.length, 3);
  unlinkSync(join(state.folder, 'tasks', key, 'journal', '000003.json'));
  unlinkSync(join(state.folder, 'tasks', key, 'journal', '000002.json'));
  assert.equal(openJournal(state, key, { memory }).look().reason, 'Records were taken back.');
  assert.equal(openJournal(state, key).look().ok, true, 'a program without that memory sees nothing');
  assert.throws(() => { journal.memory().count = 0; }, TypeError);
});

const grantFor = (state, fields = {}) => {
  const { text = 'Summarize this text.', ...rest } = fields;
  return { args: ['--host', 'claude'], form: formFor(state, { text }), texts: { text, context: null, outputSchema: null }, program: PROGRAM, memory: { count: 2, head: DIGEST }, ...rest };
};
const bytesOf = (content) => Buffer.from(writeGrant(content));

test('a grant arrives with exactly the text that was sealed, whatever it holds', (t) => {
  const state = stateOf(t);
  forAll(300, 421, (random) => {
    const text = `${randomString(random, ' \t\r\n"\'\\中文é😀{}\u0000\u2028a', 40)}x${randomString(random, ' \r\n中', 5)}`;
    const grant = readGrant(bytesOf(grantFor(state, { text })));
    assert.equal(grant?.texts.text, text);
    assert.equal(grant.form.input.text.bytes, Buffer.byteLength(text));
  });
  const largest = `x${'\u0001'.repeat(64 * 1024 - 1)}`;
  const outputSchema = JSON.stringify({ description: '\u0001'.repeat(10_000) });
  const bytes = bytesOf(grantFor(state, { form: formFor(state, { text: largest, context: largest, outputSchema: JSON.parse(outputSchema) }), texts: { text: largest, context: largest, outputSchema } }));
  assert.ok(bytes.length < GRANT_BYTES);
  assert.deepEqual(readGrant(bytes).texts, { text: largest, context: largest, outputSchema });
});

test('a grant that is cut, changed, has another form or another text is none', (t) => {
  const state = stateOf(t);
  const whole = grantFor(state);
  const bytes = bytesOf(whole);
  assert.notEqual(readGrant(bytes), null);
  for (const length of [0, 1, bytes.length >> 1, bytes.length - 1]) assert.equal(readGrant(bytes.subarray(0, length)), null, `${length} bytes`);
  for (const added of [Buffer.concat([bytes, bytes]), Buffer.concat([bytes, Buffer.from('\n')]), Buffer.concat([Buffer.from([0xff]), bytes]), Buffer.concat([Buffer.from('\ufeff'), bytes]), Buffer.from('null\n'), Buffer.from('[]\n')]) assert.equal(readGrant(added), null);
  assert.equal(readGrant(Buffer.concat([Buffer.alloc(GRANT_BYTES, ' '), bytes])), null, 'too long');
  const wrong = {
    args: [null, 'x', [1]], form: [null, {}, { ...whole.form, digest: DIGEST }, { ...whole.form, caller: 'other' }], texts: [null, 1, [], { text: whole.texts.text }, ...[{ text: 'Summarize this text. ' }, { text: 'Summarize this text' }, { text: null }, { context: '' }, { outputSchema: '{}' }, { more: null }].map((part) => ({ ...whole.texts, ...part }))],
    program: [null, {}, { ...PROGRAM, path: 1 }, { ...PROGRAM, identity: null }, { ...PROGRAM, identity: { ...PROGRAM.identity, ino: '3' } }, { ...PROGRAM, extra: 1 }],
    memory: [null, {}, { count: 0, head: DIGEST }, { count: 1, head: 'x' }, { count: 1.5, head: DIGEST }],
  };
  assert.deepEqual(Object.keys(wrong).sort(), Object.keys(whole).sort());
  for (const [name, values] of Object.entries(wrong)) for (const value of values) assert.equal(readGrant(bytesOf({ ...whole, [name]: value })), null, `${name}: ${JSON.stringify(value)}`);
  for (const name of Object.keys(whole)) assert.equal(readGrant(bytesOf({ ...whole, [name]: undefined })), null, `without ${name}`);
  assert.equal(readGrant(bytesOf({ ...whole, extra: 1 })), null);
  assert.equal(readGrant(Buffer.from(`${JSON.stringify({ ...whole, version: 2 })}\n`)), null);
});

test('only the sealed texts count as sealed, and half of a character pair never does', (t) => {
  const state = stateOf(t);
  const form = formFor(state, { text: 'a\r\n ', context: 'c' });
  const isSealed = (one, text, context = 'c') => areSealed(one, { text, context, outputSchema: null });
  assert.deepEqual(['a\r\n ', 'a\n ', 'a\r\n', 'a\r\n  '].map((text) => isSealed(form, text)), [true, false, false, false]);
  assert.deepEqual([isSealed(form, 'a\r\n ', 'C'), isSealed(form, 'a\r\n ', null), isSealed(formFor(state, { text: 'a' }), 'a')], [false, false, false]);
  const replaced = formFor(state, { text: '\ufffd' });
  assert.deepEqual([isSealed(replaced, '\ufffd', null), isSealed(replaced, '\ud800', null)], [true, false], 'both have the same bytes');
});

test('a claim holds for a minute and not before its time', () => {
  assert.deepEqual([NOW, NOW + CLAIM_MS, NOW + CLAIM_MS + 1, NOW - 1].map((now) => isStale(NOW, now)), [false, false, true, true]);
});

const instanceWith = (limits, fields = {}) => ({ kind: 'file', caller: 'user-1', limits: { ...NO_RIGHTS, ...limits }, policy: { trusted: false }, ...fields });

test('what was granted must still agree with the installation, the caller, the workspace and every limit', (t) => {
  const form = { instance: 'i', caller: 'user-1', workspace: '/w', effective: { ...NO_RIGHTS, read: ['src/'] } };
  const problem = (fields = {}, changed = {}) => presentProblem({ ...form, ...changed }, { instance: instanceWith({ read: ['./'] }), binding: 'i', workspaces: ['/v', '/w'], remembered: null, ...fields })?.code ?? null;
  assert.equal(problem(), null);
  assert.equal(problem({ binding: 'j' }), 'instance_mismatch');
  assert.equal(problem({}, { caller: 'user-2' }), 'instance_mismatch');
  assert.equal(problem({ workspaces: ['/v'] }), 'instance_mismatch');
  assert.equal(problem({ workspaces: [] }, { workspace: '' }), null, 'a task without files needs no workspace');
  assert.equal(problem({ instance: instanceWith({ read: ['docs/'] }) }), 'right_not_granted');
  assert.equal(problem({ remembered: { ...NO_RIGHTS, read: ['docs/'] } }), 'right_not_granted');
  assert.equal(problem({ remembered: { ...NO_RIGHTS, read: ['src/'] } }), null);
});

test('an installation keeps every limit that it once declared, and only a protected file or the host needs no memory', (t) => {
  const state = stateOf(t);
  const wide = instanceWith({ read: ['./'], commands: true });
  assert.deepEqual(rememberedLimits(state, wide), { ok: true, limits: null });
  assert.deepEqual(rememberLimits(state, wide).limits, wide.limits);
  assert.deepEqual(rememberLimits(state, instanceWith({ read: ['src/'], webSearch: true })).limits, { ...NO_RIGHTS, read: ['src/'] });
  // The declaration is wide again, or lost: what was declared in between still counts.
  assert.deepEqual([rememberLimits(state, wide).limits, rememberedLimits(state, instanceWith({})).limits], [{ ...NO_RIGHTS, read: ['src/'] }, { ...NO_RIGHTS, read: ['src/'] }]);
  assert.equal(readdirSync(join(state.folder, 'limits')).length, 2, 'the same declaration is kept once');
  for (const other of [instanceWith({ read: ['./'] }, { kind: 'host' }), instanceWith({ read: ['./'] }, { policy: { trusted: true } })]) {
    const empty = stateOf(t);
    assert.deepEqual([rememberLimits(empty, other), readdirSync(empty.folder).includes('limits')], [{ ok: true, limits: null }, false]);
  }
});

test('a declaration that cannot be read or written lets nothing start', (t) => {
  const state = stateOf(t);
  const instance = instanceWith({ read: ['./'] });
  assert.equal(withDisk('linkSync', failing('ENOSPC'), () => rememberLimits(state, instance)).code, 'state_unavailable');
  rememberLimits(state, instance);
  assert.equal(withDisk('readdirSync', failing('EIO'), () => rememberedLimits(state, instance)).code, 'state_unavailable');
  const folder = join(state.folder, 'limits');
  const [name] = readdirSync(folder);
  writeFileSync(join(folder, 'note.txt'), '');
  assert.equal(rememberedLimits(state, instance).code, 'state_integrity_unproven');
  unlinkSync(join(folder, 'note.txt'));
  for (const text of ['{', JSON.stringify({ version: 1, limits: { ...NO_RIGHTS, read: ['./'], commands: true } })]) {
    writeFileSync(join(folder, name), text);
    assert.equal(rememberedLimits(state, instance).code, 'state_integrity_unproven', text.slice(0, 30));
  }
  unlinkSync(join(folder, name));
  // The name agrees with the content, but the content is no declaration.
  for (const entry of [{}, { version: 2, limits: instance.limits }, { version: 1, limits: instance.limits, extra: 1 }, { version: 1, limits: { read: ['./'] } }]) {
    const path = join(folder, `${digestOf(entry)}.json`);
    writeFileSync(path, JSON.stringify(entry));
    assert.equal(rememberedLimits(state, instance).code, 'state_integrity_unproven', JSON.stringify(entry));
    unlinkSync(path);
  }
});

test('the open objects of a task at work count with their upper size, because its supervisor still writes', (t) => {
  const state = stateOf(t);
  const { journal, form } = taskIn(state);
  const added = addObject(state, journal, { class: 'run', path: 'run-1', shape: 'tree', bytes: 5000, entries: 5 }, { now: clock });
  assert.equal(added.ok, true);
  journal.append(() => ({ record: startOf(form) }));
  const isStopped = () => !isAtWork(journal.look().view);
  const reserved = () => readdirSync(join(state.folder, 'space')).filter((name) => !name.startsWith('.'));
  assert.equal(rebuildSpace(state, { isStopped }).corrected, 0);
  assert.deepEqual(reserved().map((name) => name.split('.').slice(2).join('.')), ['5000.5.reserved']);
  const { begun, ended } = stagesFor(form);
  for (const record of [begun, ended]) journal.append(() => ({ record }));
  assert.equal(rebuildSpace(state, { isStopped }).corrected, 1);
  assert.ok(reserved().some((name) => name.endsWith('.0.1.measured')), reserved().join());
});
