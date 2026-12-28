// SPDX-License-Identifier: Apache-2.0
/** @file Checks what an attempt that ended badly holds back, what it says first, and that nothing of it touches the work of the user. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { textDigest } from '../../plugins/agy/scripts/lib/canonical.mjs';
import { TOOLS } from '../../plugins/agy/scripts/lib/operations.mjs';
import { identity } from '../../plugins/agy/scripts/lib/process.mjs';
import { addObject, sealContent } from '../../plugins/agy/scripts/lib/task-objects.mjs';
import { answerOf } from '../../plugins/agy/scripts/lib/task-places.mjs';
import { ENDINGS, READ, WAITING, WHEN_ALLOWED, ended, startedAndHeard, tasksAt } from '../endings-stage.mjs';
import { PLUGIN_ROOT } from '../helpers.mjs';
import { asked, callerAt, replying, served } from '../operations-stage.mjs';
import { NEEDS_LIST } from '../run-stage.mjs';
import { installed } from '../start-stage.mjs';
import { everythingIn, fill } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const CHANGED = 'A protected file changed, and nobody knows why. Nothing was rolled back.';
const PARTLY = 'The check of the protected files is incomplete, so a change of one of them could have gone unnoticed.';
const DATA = Object.freeze({ 'src/a.txt': 'a', 'src/old.txt': 'o', 'app.db': 'rows', 'data/old.csv': '1' });
const stateOf = (report, id) => report.checks.find((check) => check.id === id)?.state;
const resumeOf = ({ id }) => ({ request: asked({ task: { id, attempt: 2 }, resume: 1, text: 'Go on.' }) });

// Leaves a finished attempt as a supervisor would have sealed it, with these facts about its programs.
const sealedWith = (t, { writers, survivors = [] }) => {
  const place = installed(t, { instance: { showsNotices: true } });
  const { state, journal, form } = place;
  const now = Date.now;
  const note = (kind, more = {}) => assert.equal(journal.append(() => ({ record: { kind, form: form.digest, task: form.task.key, attempt: 1, at: now(), ...more } })).ok, true, kind);
  note('release', { action: 'run' });
  note('begun', { pid: 7, started: null });
  const answer = addObject(state, journal, { ...answerOf(1), bytes: 100_000, entries: 1, needs: [] }, { now });
  note('spawned', { pid: 8, version: '1.6.4' });
  note('received', { bytes: form.input.text.bytes, digest: form.input.text.sha256 });
  const facts = { promptSent: true, resultStatus: 'success', structuredOutput: { findings: [] }, response: 'x', conversationId: '00000000-0000-4000-8000-000000000001', denials: [], drain: { survivors, areProven: true, failures: [] } };
  const given = { ...form.input, outputSchema: { bytes: 2, sha256: 'x' }, tools: [], project: null, changes: null, isolation: { provider: 'p', limits: [] } };
  assert.equal(sealContent(state, journal, answer, { version: 1, end: { outcome: 'completed', code: 'completed' }, given, report: { state: 'ran', reached: 'task', version: '1.6.4', foreign: null, stop: null, writers, facts } }, { now }).ok, true);
  note('ended', { outcome: 'completed', code: 'completed' });
  return { ...callerAt(place), task: { id: form.task.id, attempt: 1 } };
};

test(nameOf('A6-02'), async (t) => {
  const { place, report } = await ended(t, 'unknown');
  assert.deepEqual([report.state, report.code, stateOf(report, 'programs'), stateOf(report, 'project')], ['unknown', 'end_unknown', 'INCONCLUSIVE', 'INCONCLUSIVE']);
  assert.equal((await place.call('start', resumeOf(report.task))).code, 'resume_unavailable');
  assert.equal((await place.submit({ ...READ, task: { id: report.task.id, attempt: 2 } })).code, 'task_busy');
  // The run itself ended well, and only the end of one of its programs is not proven.
  const unproven = sealedWith(t, { writers: 'unproven' });
  assert.deepEqual([(await unproven.call('status', { task: unproven.task })).state, stateOf(await unproven.call('status', { task: unproven.task }), 'programs')], ['completed', 'INCONCLUSIVE']);
  const held = await unproven.call('start', resumeOf(unproven.task));
  assert.deepEqual([held.code, held.reason], ['resume_unavailable', 'Nobody can prove that every program of the earlier run has ended, and one of them could still write in this conversation.']);
  const proven = sealedWith(t, { writers: 'stopped' });
  assert.equal((await proven.call('check', resumeOf(proven.task))).wouldStart, true);
  // Nothing takes over or releases what a run left. Whoever adds such an operation must hold it back here as well.
  assert.deepEqual(TOOLS.map(({ name }) => name), ['describe', 'check', 'start', 'approve', 'wait', 'status', 'result', 'cancel']);
});

test('another program that has the number of a dead supervisor by now does not bring its run back', NEEDS_LIST, async (t) => {
  const { startedAt } = await identity(process.pid);
  for (const [started, state] of [[startedAt, 'running'], [null, 'running'], ['another start', 'unknown']]) {
    const place = installed(t, { instance: { showsNotices: true } });
    const { journal, form } = place;
    for (const [kind, more] of [['release', { action: 'run' }], ['begun', { pid: process.pid, started }]]) journal.append(() => ({ record: { kind, form: form.digest, task: form.task.key, attempt: 1, at: Date.now(), ...more } }));
    assert.equal((await callerAt(place).call('status', { task: { id: form.task.id } })).state, state, String(started));
  }
});

test(nameOf('A6-03'), async (t) => {
  const { call, task, connected } = sealedWith(t, { writers: 'unproven', survivors: [{ identity: { pid: 4711, startedAt: 's', command: 'helper' } }] });
  const WARNING = '1 programs of this run were still at work when it had ended; run.stillAtWork names them.';
  const result = await call('result', { task });
  assert.deepEqual([Object.keys(result)[1], result.warning, result.run.stillAtWork], ['warning', WARNING, [{ pid: 4711, name: 'helper' }]]);
  // The answer is what agy gave, without a word of the warning.
  assert.deepEqual([result.answer.format, result.answer.part.text], ['json', '{"findings":[]}']);
  // It also leads the text that a client gets.
  const client = connected();
  await client.call('result', { task });
  assert.ok(client.written().includes(JSON.stringify(`{"ok":true,"warning":"${WARNING}",`).slice(1, -1)));
  client.close();
  assert.equal((await proofOf(t)).warning, null);
  for (const name of ['result', 'review', 'adversarial-review', 'rescue']) {
    const text = readFileSync(join(PLUGIN_ROOT, 'commands', `${name}.md`), 'utf8');
    assert.match(text, /How to show a result:\n\n- When `warning` is not null, show it in bold as the first line, before the answer\. Never write it into the answer\.\n- Show the whole answer\./, name);
  }
  for (const name of ['status', 'cancel']) assert.match(readFileSync(join(PLUGIN_ROOT, 'commands', `${name}.md`), 'utf8'), /When `warning` is not null, show it as the first line\./, name);
});
const proofOf = async (t) => {
  const { call, task } = sealedWith(t, { writers: 'stopped' });
  return call('result', { task });
};

test(nameOf('A6-04'), async (t) => {
  for (const name of ['cancelled', 'unknown']) {
    const [options, act] = ENDINGS[name];
    const place = served(t, { ...options, files: DATA });
    // The user works on while agy runs, and goes on when the run is interrupted.
    const during = { ...place, call: async (...args) => { edit(place); return place.call(...args); } };
    assert.equal((await act(during)).state, name);
    const after = everythingIn(place.project);
    for (const operation of ['status', 'result', 'cancel']) await place.call(operation, { task: tasksAt(place)[0].records[0].sealed.task });
    assert.deepEqual(everythingIn(place.project), after, name);
    assert.deepEqual([readFileSync(join(place.project, 'src/a.txt'), 'utf8'), readdirSync(join(place.project, 'src')).sort()], ['edited', ['a.txt', 'new.txt']], name);
  }
});
const edit = ({ project }) => {
  writeFileSync(join(project, 'src/a.txt'), 'edited');
  fill(project, { 'src/new.txt': 'n' });
  rmSync(join(project, 'src/old.txt'), { force: true });
};

test(nameOf('A6-06'), async (t) => {
  const place = served(t, { files: DATA, script: WAITING });
  const task = await startedAndHeard(place, READ);
  edit(place);
  writeFileSync(join(place.project, 'app.db'), 'ROWS');
  rmSync(join(place.project, 'data/old.csv'));
  fill(place.project, { 'data/new.csv': '2' });
  await place.call('cancel', { task });
  assert.equal((await place.call('wait', { task, seconds: 60 })).state, 'cancelled');
  const { project } = await place.call('result', { task });
  const pathsIn = ({ added, changed, removed }) => [added, changed, removed].map(({ first }) => first.map(({ path }) => path));
  assert.deepEqual([pathsIn(project.ordinary), project.ordinary.isWhole], [[['src/new.txt'], ['src/a.txt'], ['src/old.txt']], true]);
  assert.deepEqual([project.protected.added.first, project.protected.changed.first, project.protected.removed.first], [
    [{ path: 'data/new.csv', before: null, after: textDigest('2') }], [{ path: 'app.db', before: textDigest('rows'), after: textDigest('ROWS') }], [{ path: 'data/old.csv', before: textDigest('1'), after: null }],
  ]);
  assert.deepEqual([project.coverage.before.isWhole, project.coverage.after.isWhole], [true, true]);
  // The reference names the record and proves its content, without a place on this machine.
  const [{ objects }] = tasksAt(place);
  const kept = objects.find((entry) => entry.class === 'snapshot');
  assert.deepEqual([project.record, JSON.stringify(project).includes(place.base)], [{ object: kept.object, digest: kept.sealed.digest }, false]);

  // Nobody finished the look: the report says that nobody knows, and claims no change.
  const { place: lost, report } = await ended(t, 'unknown');
  const result = await lost.call('result', { task: report.task });
  assert.deepEqual([result.state, result.warning, result.project, result.judgments.acceptance.state, result.openPoints.includes(PARTLY)], ['unknown', null, null, 'blocked', true]);
});

test(nameOf('S2-17'), async (t) => {
  const place = served(t, { files: DATA, script: replying("'done'", "writeFileSync('project/src/a.txt', 'X');") });
  const report = await place.through({ ...READ, task: { id: 'mine' } });
  assert.match(report.warning, /^The run wrote outside of its right, so its result is rejected\.$/);
  const refused = await place.call('start', resumeOf(report.task));
  assert.deepEqual([refused.code, refused.reason], ['resume_unavailable', 'A run of this conversation wrote outside of its right, or nobody can tell whether it did.']);
  // What was written stays where it is, as evidence, and the project is as it was.
  const [{ folders: [, work] }] = tasksAt(place);
  assert.deepEqual([readFileSync(join(work, 'run-1/files/project/src/a.txt'), 'utf8'), readFileSync(join(place.project, 'src/a.txt'), 'utf8')], ['X', 'a']);

  // Somebody changed the record of the check, so nobody knows any more what the run did.
  const other = served(t, { files: DATA });
  const { task, warning } = await other.through({ ...READ, task: { id: 'mine' } });
  assert.deepEqual([warning, (await other.call('check', resumeOf(task))).wouldStart], [null, true]);
  const [{ objects }] = tasksAt(other);
  const check = objects.find((entry) => entry.class === 'snapshot').place;
  writeFileSync(check, readFileSync(check, 'utf8').replace('"count":0', '"count":1'));
  const later = await other.call('result', { task });
  assert.deepEqual([later.state, later.warning, later.judgments.acceptance.state, later.judgments.acceptance.doubts.length], ['completed', null, 'blocked', 2]);
  assert.equal((await other.call('start', resumeOf(task))).code, 'resume_unavailable');
});

test(nameOf('J4-04'), async (t) => {
  const place = served(t, { files: DATA, script: replying("'done'", WHEN_ALLOWED) });
  const task = await startedAndHeard(place, READ);
  writeFileSync(join(place.project, 'app.db'), 'ROWS');
  writeFileSync(join(place.record, 'go'), '');
  const report = await place.call('wait', { task, seconds: 60 });
  // The run succeeded and broke no right, and still nobody may take its result over before somebody has looked.
  assert.deepEqual([report.state, report.judgments.execution, report.judgments.violations.state, report.judgments.acceptance], ['completed', 'succeeded', 'none', { state: 'blocked', reasons: [CHANGED], doubts: [] }]);
  assert.equal(report.warning, CHANGED);
  const result = await place.call('result', { task });
  assert.deepEqual([result.answer.part.text, result.warning, readFileSync(join(place.project, 'app.db'), 'utf8')], ['done', CHANGED, 'ROWS']);
});
