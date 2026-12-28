// SPDX-License-Identifier: Apache-2.0
/** @file Checks what the report about an attempt says when exactly one thing about it is missing or went wrong, and how its answer is taken out and cut. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PART_BYTES, answerIn, partOf } from '../plugins/agy/scripts/lib/task-answer.mjs';
import { detailsOf, reportOf } from '../plugins/agy/scripts/lib/task-report.mjs';

const own = (kind, more = {}) => ({ kind, form: 'd', attempt: 1, at: 7, ...more });
const COMPLETED = Object.freeze([own('notice', { channel: 'c' }), own('release'), own('begun'), own('spawned', { version: '1.6.4' }), own('received'), own('ended', { outcome: 'completed', code: 'completed' })]);
const without = (...kinds) => COMPLETED.filter(({ kind }) => !kinds.includes(kind));
const FACTS = Object.freeze({ promptSent: true, resultStatus: 'success', responseText: 'Done.', numTurns: 3, usage: { total: 9 }, init: null, denials: [] });

// An attempt of which everything is known and right, except for what a test changes.
const attemptWith = ({ facts = {}, report = {}, given = {}, form = {}, ...more } = {}) => ({
  form: { digest: 'd', task: { id: 'mine', attempt: 1 }, options: {}, limits: {}, commands: [], omitted: [], effective: { read: [] }, ...form },
  records: COMPLETED,
  isAlive: false,
  isVerified: true,
  left: { status: 'valid', hasLog: true, check: null, content: { given: { isolation: { provider: 'p' }, ...given }, report: { state: 'ran', reached: 'task', version: '1.6.4', foreign: null, writers: 'stopped', facts: { ...FACTS, ...facts }, ...report } } },
  shown: (text) => text.replaceAll('/private/', ''),
  timeOf: (ms) => `time ${ms}`,
  ...more,
});
const NOTHING_LEFT = Object.freeze({ status: 'missing', content: null, check: null });
const notPassed = ({ checks }) => Object.fromEntries(checks.filter(({ state }) => state !== 'PASSED').map(({ id, state }) => [id, state]));

test('each thing that is not proven stands in the report as one open point, and nothing else does', () => {
  const change = (kind, withoutPatch) => ({ path: 'a', kind, withoutPatch });
  const cases = [
    [{}, 'completed', {}, []],
    [{ records: without('notice') }, 'completed', { notice: 'FAILED' }, [/without a notice/]],
    [{ records: without('received') }, 'completed', { text: 'INCONCLUSIVE' }, [/^Whether agy took the text is not known/]],
    [{ report: { writers: 'unknown' } }, 'completed', { programs: 'INCONCLUSIVE' }, [/every program of the run has ended/]],
    [{ report: { foreign: 'run_command' } }, 'failed', { tools: 'FAILED' }, []],
    [{ isVerified: false }, 'completed', { records: 'INCONCLUSIVE' }, [/^Another program of the same user/]],
    [{ form: { omitted: ['read', 'webSearch'] } }, 'completed', {}, [/these rights: read, webSearch\.$/]],
    [{ given: { project: { leftOut: [{}, {}] } } }, 'completed', {}, [/^2 files or folders of the project stayed out/]],
    [{ given: { changes: { list: [change('modified', null), change('added', null), change('modified', 'large')] } } }, 'completed', {}, [/^1 changed files are named to agy/]],
    [{ given: { changes: { list: [change('modified', null), change('unknown', 'link')] } } }, 'completed', {}, [/^Whether 1 files or folders changed is not known/]],
    [{ facts: { decodeFailures: 4 } }, 'completed', {}, [/^4 lines of agy could not be read/]],
  ];
  for (const [change_, state, checks, points] of cases) {
    const report = reportOf(attemptWith(change_));
    const name = JSON.stringify(change_);
    assert.deepEqual([report.state, notPassed(report)], [state, checks], name);
    assert.equal(report.openPoints.length, points.length, `${name}: ${report.openPoints.join(' ')}`);
    points.forEach((point, index) => assert.match(report.openPoints[index], point));
  }
  // Without the sealed answer a recorded success is none.
  const changed = reportOf(attemptWith({ left: { status: 'changed', content: null } }));
  assert.deepEqual([changed.state, changed.code, changed.openPoints], ['failed', 'proof_failed', ['The stored answer is missing or was changed.']]);
  const missing = reportOf(attemptWith({ left: NOTHING_LEFT }));
  assert.deepEqual([missing.state, missing.code, missing.checks.find(({ id }) => id === 'answer').state], ['unknown', 'proof_missing', 'INCONCLUSIVE']);
});

test('what became of the project is claimed only from a finished check, and a change names no cause', () => {
  const nothing = { count: 0, first: [] };
  const part = (verdict, changed = nothing) => ({ verdict, isWhole: verdict !== 'unknown', added: nothing, removed: nothing, changed });
  const check = (more = {}) => ({ version: 1, isFinal: true, before: { sha256: 'a', coverage: { isWhole: true } }, after: { coverage: { isWhole: true } }, ordinary: part('unchanged'), protected: part('unchanged'), ...more });
  const about = (kept, more = {}) => {
    const attempt = attemptWith({ form: { effective: { read: ['./'] } }, ...more });
    const facts = { ...attempt, left: { ...attempt.left, check: kept } };
    const report = reportOf(facts);
    return [report.checks.find(({ id }) => id === 'project').state, report.state, report.openPoints.filter((point) => /protected/.test(point)), detailsOf(facts).project];
  };
  const refused = { records: [...without('spawned', 'received', 'ended'), own('ended', { outcome: 'refused', code: 'quota_exceeded' })] };
  const unknown = ['Whether a protected file of the project changed during the attempt is not known.'];
  const three = Array.from({ length: 60 }, (_, index) => ({ path: `${index}.db`, before: 'x', after: 'y' }));
  const rows = [
    [about(check()), 'PASSED', 'completed', []],
    [about(check({ ordinary: part('changed', { count: 1, first: [{ path: 'a.txt' }] }) })), 'PASSED', 'completed', []],
    [about(check({ protected: part('changed', { count: 1200, first: three }) })), 'FAILED', 'completed', ['1200 protected files of the project changed during the attempt. Nobody knows who changed them, and nothing was rolled back.']],
    [about(check({ protected: part('unknown'), after: null })), 'INCONCLUSIVE', 'completed', unknown],
    [about(check({ isFinal: false })), 'INCONCLUSIVE', 'completed', []],
    [about(null), 'INCONCLUSIVE', 'completed', unknown],
    [about(null, refused), 'NOT_RUN', 'refused', []],
    [about(check({ before: null, protected: part('unknown') }), refused), 'NOT_RUN', 'refused', []],
    [about(null, { records: without('ended'), isAlive: true }), 'NOT_RUN', 'running', []],
    [about(null, { records: without('ended') }), 'INCONCLUSIVE', 'unknown', unknown],
    // Nothing happened yet, or never.
    [about(null, { records: COMPLETED.slice(0, 1), left: NOTHING_LEFT }), 'NOT_RUN', 'waiting', []],
    [about(null, { records: [COMPLETED[0], own('cancel')], left: NOTHING_LEFT }), 'NOT_RUN', 'cancelled', []],
  ];
  for (const [[state, outcome, points], ...expected] of rows) assert.deepEqual([state, outcome, points], expected);
  const [[, , , shown], , [, , , many]] = rows.map(([one]) => one);
  assert.deepEqual([shown.isFinal, shown.coverage, shown.protected.verdict, many.protected.changed.count, many.protected.changed.first.length], [true, { before: { isWhole: true }, after: { isWhole: true } }, 'unchanged', 1200, 50]);
  // A task without files of a project has no such check at all.
  assert.ok(!reportOf(attemptWith()).checks.some(({ id }) => id === 'project'));
});

test('only what agy said counts as observed, and before the end nothing of it is claimed', () => {
  const { run, at } = reportOf(attemptWith());
  assert.deepEqual(run.observed, { agy: '1.6.4', model: 'unknown', effort: 'unknown', permissionMode: 'unknown', turns: 3, tokens: { total: 9 } });
  assert.deepEqual([run.isolation, at, typeof run.log], ['p', { released: 'time 7', ended: 'time 7' }, 'string']);
  const running = reportOf(attemptWith({ records: without('spawned', 'received', 'ended'), isAlive: true, left: NOTHING_LEFT }));
  assert.deepEqual([running.state, running.run.observed, running.run.isolation, running.run.log, running.at.ended], ['running', null, null, null, null]);
  assert.deepEqual(notPassed(running), { isolation: 'NOT_RUN', rights: 'NOT_RUN', text: 'NOT_RUN', tools: 'NOT_RUN', programs: 'NOT_RUN', answer: 'NOT_RUN' });
});

test('the service of agy counts as reached only when it answered, and an open run can be anywhere', () => {
  const service = (changes) => reportOf(attemptWith(changes)).backend.parts.find(({ part }) => part === 'service').state;
  const ended = (outcome, code) => [...without('ended'), own('ended', { outcome, code })];
  const failed = (facts, code = 'agent_error') => ({ records: ended('failed', code), facts: { resultStatus: 'error', responseText: null, ...facts } });
  assert.deepEqual([service({ facts: { responseText: null } }), service(failed({ responseText: 'half' })), service(failed({})), service(failed({}, 'quota_exhausted'))], ['PASSED', 'PASSED', 'INCONCLUSIVE', 'PASSED']);
  const early = (...records) => service({ records: [own('notice', { channel: 'c' }), own('release'), ...records], left: NOTHING_LEFT, isAlive: true });
  assert.deepEqual([early(), early(own('begun')), early(own('begun'), own('ended', { outcome: 'refused', code: 'not_recorded' }))], ['NOT_RUN', 'INCONCLUSIVE', 'NOT_RUN']);
});

test('the words of agy about its tools are kept, with its places changed and long ones cut at the front', () => {
  const denial = { action: 'read_file', displayName: null, tool: 'read_file', target: '/private/a.txt' };
  const { native } = detailsOf(attemptWith({ facts: {
    otherToolErrors: [{ tool: 'grep', text: `${'x'.repeat(3000)}/private/end` }],
    denials: [denial, { ...denial, displayName: 'Read', target: null }],
  } }));
  assert.deepEqual(native.toolErrors.map(({ tool, text }) => [tool, text.length, text.startsWith('[cut] x'), text.endsWith('xend')]), [['grep', 2048 + '[cut] '.length, true, true]]);
  assert.deepEqual(native.denials, [{ action: 'read_file', tool: 'read_file', target: 'a.txt' }, { action: 'read_file', tool: 'Read', target: null }]);
  assert.deepEqual(detailsOf(attemptWith({ left: NOTHING_LEFT })), { delivered: null, native: null, output: null, project: null });
});

test('of the commands a report claims only what was kept about them', () => {
  const ran = (ended, writers = 'stopped') => ({ command: 'x', started: true, ended, exitCode: 0, writers });
  const missed = { command: 'x', started: false, code: 'timeout', reason: 'r' };
  const pointsOf = (commands, more = {}) => {
    const attempt = attemptWith({ form: { commands: commands === null ? ['x'] : commands.map(({ command }) => command) }, ...more });
    const report = reportOf({ ...attempt, left: { ...attempt.left, commands } });
    return [notPassed(report), report.openPoints];
  };
  assert.deepEqual(pointsOf([ran('exit'), ran('exit')]), [{}, []]);
  assert.deepEqual(pointsOf([ran('exit', 'unproven')]), [{ programs: 'INCONCLUSIVE' }, ['Whether every program of the run has ended could not be proven.']]);
  assert.deepEqual(pointsOf([ran('exit'), ran('timeout'), missed]), [{ commands: 'FAILED' }, ['1 of 3 announced commands were stopped before their own end.', '1 of 3 announced commands did not run: r.']]);
  assert.deepEqual(pointsOf([missed]), [{ commands: 'NOT_RUN' }, ['1 of 1 announced commands did not run: r.']]);
  assert.deepEqual(pointsOf(null), [{ commands: 'INCONCLUSIVE', programs: 'INCONCLUSIVE' }, ['What became of the announced commands is not known.', 'Whether every program of the run has ended could not be proven.']]);
  // While the commands may still be at work, nobody asks yet whether they have ended, and the copy is no open point.
  const during = attemptWith({ form: { commands: ['x'] }, records: without('ended'), isAlive: true });
  const running = reportOf({ ...during, left: { ...during.left, commands: null, hasCopy: true } });
  assert.deepEqual([running.state, notPassed(running), running.openPoints], ['running', { commands: 'NOT_RUN', programs: 'NOT_RUN' }, []]);
  // The program that watched them is gone, so nobody will ever tell.
  const lost = reportOf({ ...during, isAlive: false, left: { ...during.left, commands: null } });
  assert.deepEqual([lost.state, notPassed(lost).programs], ['unknown', 'INCONCLUSIVE']);
  // Afterwards the report says what is there, and draws no conclusion from anything else.
  for (const [hasCopy, writers] of [[true, 'unproven'], [true, 'stopped'], [false, 'unproven']]) {
    const attempt = attemptWith({ report: { writers } });
    const { openPoints } = reportOf({ ...attempt, left: { ...attempt.left, hasCopy } });
    assert.deepEqual(openPoints.map((point) => point.startsWith('The copy of the project is still there.')), [...(writers === 'stopped' ? [] : [false]), ...(hasCopy ? [true] : [])]);
  }
  // An attempt that nobody has started yet has no commands that anybody could miss.
  assert.deepEqual(reportOf(attemptWith({ form: { commands: ['x'] }, records: [own('notice', { channel: 'c' })], left: NOTHING_LEFT })).openPoints, []);
});

test('an answer is JSON only when agy gave the form that was asked for, and its parts have no empty one', () => {
  const answer = (outputSchema, facts) => answerIn({ given: { outputSchema }, report: { facts } }, (text) => text);
  assert.deepEqual(answer({}, { structuredOutput: { a: 1 }, response: 'x' }), { format: 'json', text: '{"a":1}' });
  assert.deepEqual([answer({}, { response: 'x' }), answer(null, { structuredOutput: { a: 1 }, response: 'x' })], [{ format: 'text', text: 'x' }, { format: 'text', text: 'x' }]);
  assert.deepEqual([answer(null, { response: ' \n' }), answerIn({ given: null, report: {} }, String)], [null, null]);
  const sizes = (text) => Array.from({ length: partOf(text, 1).whole.parts }, (_, index) => partOf(text, index + 1).part.bytes);
  assert.deepEqual(['', 'x'.repeat(PART_BYTES), 'x'.repeat(PART_BYTES + 1), `x${'é'.repeat(PART_BYTES / 2)}`].map(sizes), [[0], [PART_BYTES], [PART_BYTES, 1], [PART_BYTES - 1, 2]]);
  assert.equal(partOf('x', 2), null);
});
