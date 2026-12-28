// SPDX-License-Identifier: Apache-2.0
/** @file Checks that every start has one notice before it, that the notice says what really happens, and that nothing starts without it or in the place of an approval. */

import assert from 'node:assert/strict';
import { appendFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { authorize } from '../../plugins/agy/scripts/lib/authorize.mjs';
import { MOST_COLUMNS, columnsOf, noticeFor } from '../../plugins/agy/scripts/lib/notice-text.mjs';
import { seal } from '../../plugins/agy/scripts/lib/submission.mjs';
import { circumstances, requestOf, sealedOf } from '../authorization-stage.mjs';
import { forAll, randomString } from '../generators.mjs';
import { waitFor } from '../helpers.mjs';
import { asked, callerAt, served } from '../operations-stage.mjs';
import { answering, seenBy } from '../run-stage.mjs';
import { installed } from '../start-stage.mjs';
import { everythingIn } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const READING = Object.freeze({ files: { 'a.txt': 'x' } });
const READ = Object.freeze({ rights: { read: ['./'] } });
const startsOf = (place) => { const { probes, lists, runs } = seenBy(place); return probes + lists + runs; };
const recordsOf = (place) => place.records().filter(({ kind }) => !kind.startsWith('object_'));

test(nameOf('S3-01'), async (t) => {
  const place = served(t, READING);
  const before = [];
  const say = async (text) => { before.push(startsOf(place)); return place.say(text); };
  // In the background the caller goes on at once; in the foreground it waits. The notice is the same.
  const background = await place.submit(READ, { say });
  assert.deepEqual([background.state, background.isOver, place.said.length], ['running', false, 1]);
  assert.equal((await place.call('wait', { task: background.task, seconds: 60 })).state, 'completed');
  const ran = startsOf(place);
  const foreground = await place.call('wait', { task: (await place.submit(READ, { say })).task, seconds: 60 });
  assert.equal(foreground.state, 'completed');
  assert.deepEqual([place.said.length, before, startsOf(place)], [2, [0, ran], 2 * ran], 'one notice for each start, and nothing of the start ran before it');
});

test(nameOf('S3-02'), async (t) => {
  const place = served(t, READING);
  const started = await place.submit({ ...READ, options: { model: 'model-a', effort: 'high' }, limits: { seconds: 90 }, labels: { role: 'reviewer' } });
  const { lines, facts } = started.announced;
  assert.equal(place.said[0], lines.join('\n'));
  assert.deepEqual([facts.executor, facts.purpose, facts.target, facts.effect, facts.continuation], ['agy', 'one task of the caller', { project: 'project', read: ['./'], write: [], as: 'a read-only copy', changes: null }, 'Nothing in the project changes.', 'It starts by itself after this notice.']);
  assert.deepEqual([facts.requested, facts.observed, facts.unknown.includes('the model that answers')], [{ model: 'model-a', effort: 'high' }, null, true]);
  const done = await place.call('wait', { task: started.task, seconds: 60 });
  assert.deepEqual([done.run.requested, done.run.observed.agy, done.run.observed.effort], [{ model: 'model-a', effort: 'high', seconds: 90 }, '1.6.4', 'unknown']);
});

test(nameOf('S3-03'), async (t) => {
  const place = served(t, READING);
  const refusedWith = async (around, port = {}) => {
    const before = everythingIn(place.data);
    const { ok, code } = await place.open(port)('start', { request: asked(READ) }, around);
    assert.deepEqual([ok, startsOf(place), everythingIn(place.data)], [false, 0, before], code);
    return code;
  };
  assert.equal(await refusedWith({ say: null }), 'notice_missing', 'a client that wants no messages');
  assert.equal(await refusedWith({ say: async () => false }), 'notice_missing', 'a client that is gone');
  assert.equal(await refusedWith({}, { situation: { host: { client: null, surface: 'unknown' } } }), 'notice_missing', 'a host on which nobody saw a notice');
  const leaving = new AbortController();
  assert.equal(await refusedWith({ signal: leaving.signal, say: async () => { leaving.abort(); return true; } }), 'cancelled', 'a client that gives up during the notice');
  // A notice for another request does not count for this one.
  const other = installed(t, { announced: false });
  other.journal.append(() => ({ record: { kind: 'prepared', at: Date.now(), sealed: other.formOf({ text: 'Another text.', task: { id: 'task-1', attempt: 2 } }) } }));
  other.journal.append(({ view }) => ({ record: { kind: 'notice', form: view.forms[1].digest, action: 'run', channel: 'lasting', at: Date.now(), evidence: {} } }));
  assert.deepEqual([(await other.start()).code, startsOf(other)], ['notice_missing', 0]);
});

test(nameOf('S3-09'), async (t) => {
  const place = served(t);
  const started = await place.submit({ task: { id: 'mine' } });
  const { facts } = started.announced;
  assert.deepEqual([facts.task, facts.action, facts.caller, facts.version], [{ id: 'mine', attempt: 1 }, 'run', 'ci', started.version]);
  assert.deepEqual([started.task, started.notice.channel], [{ id: 'mine', attempt: 1 }, 'declared_progress'], 'the handle is named once the start is done');
  assert.ok(place.said[0].includes('mine.1'));
  await place.call('wait', { task: started.task, seconds: 60 });
  // Another attempt is another version with a notice of its own.
  const next = await place.submit({ task: { id: 'mine', attempt: 2 }, text: 'Go on.' });
  assert.ok(next.version !== started.version && place.said[1].includes('mine.2'));
  await place.call('wait', { task: next.task, seconds: 60 });
});

test(nameOf('S3-10'), () => {
  const around = (language, labels = {}) => ({ language, labels, seconds: 1800 });
  const plain = sealedOf({ rights: { read: ['src/'] }, context: 'c' });
  const { lines, facts } = noticeFor(plain, around('en'));
  assert.deepEqual(lines, ['agy reads a copy of workspace-a: no changes, web or commands; no secrets or ignored files.', 'Goes to its model service. Task task-1.1, default model, 30 min. Starts now.']);
  assert.deepEqual([facts.recipients, facts.excluded.length], [[{ service: 'the model service of agy', receives: ['the task text', 'the context', 'the approved files that the agent reads'] }], 4]);
  assert.deepEqual(noticeFor(plain, around('zh')).lines, ['agy 将读取 workspace-a 的副本：只读，不联网查资料，不执行命令；不含密钥与被忽略的文件。', '内容会发给它的模型服务。任务 task-1.1，默认模型，最长 30 分钟。即将开始。']);
  const opening = noticeFor(sealedOf({ rights: { domains: ['docs.example.com'] } }), around('en')).facts;
  assert.deepEqual([opening.network.addresses, opening.recipients.map(({ service }) => service)], [['docs.example.com'], ['the model service of agy', 'the named web addresses']]);
  const review = sealedOf({ template: 'review', text: '', rights: { read: ['./'] } });
  assert.deepEqual(noticeFor(review, around('en')).lines, ['agy reads a copy of workspace-a and what changed: no edits, web or commands; no secrets.', 'Goes to its model service. Task task-1.1 (review), default model, 30 min. Starts now.']);
  assert.deepEqual(noticeFor(review, around('zh')).lines, ['agy 将读取 workspace-a 的副本与改动内容：只读，不联网查资料，不执行命令；不含密钥。', '内容会发给它的模型服务。任务 task-1.1（review），默认模型，最长 30 分钟。即将开始。']);
  // Whatever the names are, both lines fit, and no name can speak for the plugin.
  forAll(400, 4_400, (random) => {
    const name = (letters, most) => randomString(random, letters, most) || 'x';
    const hostile = 'aZ09._- /\\\n\r\t\u001b[31m中文é😀.。:;Approved';
    const request = requestOf({ rights: random() < 0.7 ? { read: ['./'] } : {}, task: { id: name('aZ9_-', 128), attempt: 1000 }, ...(random() < 0.5 ? { resume: 999 } : {}), ...(random() < 0.5 ? { template: 'adversarial-review' } : {}), options: { model: 'model-a', effort: 'high' } });
    const decision = authorize(request, circumstances({ predecessor: { rights: { ...circumstances().limits.caller, write: [], commands: false }, named: [] } }));
    if (!decision.ok) return;
    const form = seal({ instance: 'i', caller: 'c', workspace: `/base/${name(hostile.replaceAll('/', ''), 60)}` }, request, decision, request.resume === null ? null : 'c');
    for (const language of ['en', 'zh']) {
      const notice = noticeFor(form, around(language, { role: name(hostile, 100) }));
      assert.equal(notice.lines.length, 2);
      for (const line of notice.lines) assert.ok(columnsOf(line) <= MOST_COLUMNS && !/[\n\r\t\u001b]/.test(line), `${columnsOf(line)}: ${JSON.stringify(line)}`);
    }
  });
});

test(nameOf('S3-13'), async (t) => {
  // The records say that the attempt started and that nobody was told before.
  const place = installed(t, { announced: false, instance: { showsNotices: true } });
  const { form, journal } = place;
  const note = (kind, more = {}) => assert.equal(journal.append(() => ({ record: { kind, form: form.digest, task: form.task.key, attempt: 1, at: Date.now(), ...more } })).ok, true, kind);
  for (const [kind, more] of [['release', { action: 'run' }], ['begun', { pid: 7, started: null }], ['spawned', { pid: 8, version: '1.6.4' }], ['ended', { outcome: 'failed', code: 'agent_error' }]]) note(kind, more);
  const before = recordsOf(place).length;
  const { call } = callerAt(place);
  const report = await call('status', { task: { id: form.task.id } });
  assert.deepEqual([report.checks.find(({ id }) => id === 'notice').state, report.notice], ['FAILED', null]);
  assert.match(report.openPoints[0], /^This attempt started without a notice\./);
  assert.deepEqual(report.effects, { recorded: true, taskRan: true,textReached: 'unknown', project: 'The run had no way to write in it.' });
  // Asking again tells the same and adds no notice afterwards.
  const again = await call('start', { request: { protocol: 1, text: place.text, task: { id: form.task.id } } });
  assert.deepEqual([again.isNew, again.notice, recordsOf(place).length], [false, null, before]);
});

test(nameOf('S3-15'), async (t) => {
  const place = served(t, { script: longAnswer(100_000) });
  const { task } = await place.through({});
  const first = await place.call('result', { task });
  assert.equal(first.answer.whole.parts, 4);
  for (const part of [2, 3, 4, 1]) assert.equal((await place.call('result', { task, part })).ok, true);
  for (const name of ['status', 'wait', 'cancel']) assert.equal((await place.call(name, { task })).ok, true);
  assert.deepEqual([place.said.length, startsOf(place)], [1, 3], 'the one notice was the one of the start, and only that start asked agy its two questions and gave it the text');
});
const longAnswer = (length) => answering(`first(); process.stdin.resume(); emit({ event: 'result', result: { status: 'SUCCESS', response: 'x'.repeat(${length}) } }); process.stdout.write('', () => process.exit(0));`);

test(nameOf('A7-01'), async (t) => {
  const place = served(t, READING);
  const { announced } = await place.submit({ ...READ, labels: { role: 'reviewer' }, options: { effort: 'low' }, limits: { seconds: 600 } });
  const { facts, lines } = announced;
  assert.deepEqual([facts.role, facts.rights.effective.read, facts.tools, facts.commands, facts.network.addresses, facts.limitSeconds, facts.requested], ['reviewer', ['./'], ['read_file'], 'none', [], 600, { model: null, effort: 'low' }]);
  for (const word of ['project', 'reviewer', 'default model', 'low', 'web', 'commands', '10 min']) assert.ok(lines.join(' ').includes(word), word);
  assert.equal((await place.call('wait', { task: announced.facts.task, seconds: 60 })).state, 'completed');
});

test(nameOf('A7-02'), async (t) => {
  // agy itself says that it runs with more, as another agent or elsewhere: it does not get the text.
  for (const [extra, code] of [[{ FAKE_AGY_INIT: '{"permission_mode":"always-proceed"}' }, 'rights_unconfirmed'], [{ FAKE_AGY_INIT: '{"agent":"other"}' }, 'rights_unconfirmed'], [{ FAKE_AGY_RULES: '{"shared":{"allow":["command(git)"]}}' }, 'rights_unconfirmed']]) {
    const place = served(t, { extra });
    const report = await place.through({});
    assert.deepEqual([report.state, report.code, report.effects.textReached, seenBy(place).texts], ['refused', code, 'no', []]);
    assert.equal(report.checks.find(({ id }) => id === 'rights').state, 'FAILED');
  }
});

test(nameOf('A7-05'), async (t) => {
  const place = served(t);
  const before = everythingIn(place.data);
  const failing = {
    'it throws': async () => { throw new Error('broken'); },
    'it answers something else': async () => 'shown',
    'it never answers': () => new Promise(() => {}),
  };
  for (const [name, say] of Object.entries(failing)) {
    const { ok, code } = await place.open({ noticeMs: 200 })('start', { request: asked() }, { say });
    assert.deepEqual([ok, code, startsOf(place), everythingIn(place.data)], [false, 'notice_missing', 0, before], name);
  }
});

test(nameOf('A7-06'), async (t) => {
  const place = served(t, { mode: 'F-log-writer' });
  const started = await place.submit({ options: { model: 'model-a' } });
  assert.deepEqual([started.task.attempt, started.run.observed], [1, null]);
  const { run } = await place.call('wait', { task: started.task, seconds: 60 });
  assert.deepEqual([run.observed.agy, typeof run.observed.model, run.observed.permissionMode, run.network, run.commands], ['1.6.4', 'string', 'request-review', 'the model service of agy', 'none']);
  assert.ok(run.log !== null && !run.log.includes('/'), 'the log is named without its place');
});

test(nameOf('J1-01'), async (t) => {
  const place = served(t, READING);
  const report = await place.through(READ);
  // Nobody was asked anything, and no receipt exists.
  assert.deepEqual([report.state, place.said.length], ['completed', 1]);
  assert.match(report.notice.note, /Nobody can tell whether it was read/);
});

// A task that needs an approval. No built ability needs one yet, so the form names one for reading.
const waiting = (t, options = {}) => {
  const place = installed(t, { announced: false, ...options });
  const formFor = (fields = {}) => {
    const request = requestOf({ text: place.text, ...fields });
    const decision = { ...authorize(request, circumstances()), needsApproval: ['read'] };
    return seal({ instance: place.state.instance, caller: 'ci', workspace: '' }, request, decision);
  };
  const add = (record) => assert.equal(place.journal.append(() => ({ record })).ok, true, record.kind);
  const announce = (form, at = Date.now()) => add({ kind: 'notice', form: form.digest, action: 'run', channel: 'lasting', at, evidence: {} });
  const approve = (form, at = Date.now()) => add({ kind: 'approval', form: form.digest, action: 'run', source: 'native_prompt', at });
  const prepare = (form) => add({ kind: 'prepared', at: Date.now(), sealed: form });
  const codeOf = async (form, more = {}, port = {}) => { const { ok, code } = await place.start({ form, ...more }, port); return ok ? 'ok' : code; };
  return { ...place, formFor, announce, approve, prepare, codeOf };
};

test(nameOf('J1-02'), async (t) => {
  const place = waiting(t);
  const form = place.formFor({ task: { id: 'task-1', attempt: 2 } });
  place.prepare(form);
  place.announce(form);
  assert.equal(await place.codeOf(form), 'approval_required');
  // A receipt is no approval either.
  assert.equal(place.journal.append(() => ({ record: { kind: 'receipt', form: form.digest, action: 'run', at: Date.now() } })).ok, true);
  assert.equal(await place.codeOf(form), 'approval_required');
  place.approve(form);
  // What was approved is this request; a changed one needs a notice and an approval of its own.
  const changed = place.formFor({ task: { id: 'task-1', attempt: 3 }, options: { model: 'model-b' } });
  place.prepare(changed);
  place.announce(changed);
  assert.deepEqual([await place.codeOf(changed), startsOf(place)], ['approval_required', 0]);
  assert.equal(await place.codeOf(form), 'ok');
  assert.equal((await waitFor(() => place.endedOf(2))).outcome, 'completed');
});

test(nameOf('J1-04'), async (t) => {
  const refused = async (records, moment = 0) => {
    const place = waiting(t);
    const form = place.formFor({ task: { id: 'task-1', attempt: 2 } });
    place.prepare(form);
    const now = Date.now();
    for (const [kind, ago] of records) place[kind](form, now - ago * 1000);
    const code = await place.codeOf(form, {}, { now: () => now + moment });
    assert.equal(startsOf(place), 0);
    return code;
  };
  assert.equal(await refused([['announce', 5]]), 'approval_required', 'refused or timed out: no approval was recorded');
  assert.equal(await refused([['approve', 6], ['announce', 5]]), 'approval_required', 'given before the notice');
  assert.equal(await refused([['announce', 5], ['approve', 6]]), 'approval_required', 'its time lies before the notice');
  assert.equal(await refused([['announce', 700], ['approve', 601]]), 'approval_required', 'expired');
  assert.equal(await refused([['announce', 5], ['approve', 4]], -60_000), 'approval_required', 'from the future');
});

test(nameOf('J1-05'), async (t) => {
  const place = served(t);
  const before = everythingIn(place.data);
  // Whatever stops a request before or during its notice, no record of it is written.
  assert.equal((await place.submit({ rights: { webSearch: true } })).code, 'right_not_granted');
  assert.equal((await place.submit({}, { say: async () => false })).code, 'notice_missing');
  assert.deepEqual([(await place.open({ noticeMs: 100 })('start', { request: asked() }, { say: () => new Promise(() => {}) })).code, everythingIn(place.data)], ['notice_missing', before]);
  // Something that fails after the notice is recorded, because the notice covered it.
  const signedOut = async (text) => { rmSync(place.token); return place.say(text); };
  assert.equal((await place.submit({ task: { id: 'mine' } }, { say: signedOut })).code, 'sign_in_needed');
  const report = await place.call('status', { task: { id: 'mine' } });
  assert.deepEqual([report.state, report.effects.taskRan, report.effects.textReached, startsOf(place)], ['waiting', false, 'no', 0]);
  appendFileSync(place.token, 'synthetic sign-in\n');
  assert.equal((await place.through({ task: { id: 'mine' } })).state, 'completed', 'the same request starts it now');
});
