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
  form: { digest: 'd', task: { id: 'mine', attempt: 1 }, options: {}, limits: {}, commands: [], omitted: [], needsApproval: [], effective: { read: [] }, ...form },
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
  // Without the sealed answer a recorded success is none, and with it went the proof that the isolation held.
  const changed = reportOf(attemptWith({ left: { status: 'changed', content: null } }));
  assert.deepEqual([changed.state, changed.code, changed.openPoints], ['failed', 'proof_failed', ['Nobody can tell whether the run wrote outside of its right.', 'Whether every program of the run has ended could not be proven.', 'The stored answer is missing or was changed.']]);
  // A refusal shows that nothing of agy ran only when there never was an answer. One that is gone could tell of a run that had begun.
  const refused = (status) => reportOf(attemptWith({ records: [...without('ended'), own('ended', { outcome: 'refused', code: 'binary_changed' })], left: { status, content: null } }));
  const about = ({ checks, judgments }) => [checks.find(({ id }) => id === 'programs').state, judgments.violations.state, judgments.acceptance.state];
  assert.deepEqual([about(refused('missing')), about(refused('changed'))], [['NOT_RUN', 'none', 'open'], ['INCONCLUSIVE', 'unknown', 'blocked']]);
  const missing = reportOf(attemptWith({ left: NOTHING_LEFT }));
  assert.deepEqual([missing.state, missing.code, missing.checks.find(({ id }) => id === 'answer').state], ['unknown', 'proof_missing', 'INCONCLUSIVE']);
});

test('what became of the project is claimed only from a finished check, and a change names no cause', () => {
  const nothing = { count: 0, first: [] };
  const part = (verdict, changed = nothing) => ({ verdict, isWhole: verdict !== 'unknown', added: nothing, removed: nothing, changed });
  const check = (more = {}) => ({ version: 1, isFinal: true, written: nothing, before: { sha256: 'a', coverage: { isWhole: true } }, after: { coverage: { isWhole: true } }, ordinary: part('unchanged'), protected: part('unchanged'), ...more });
  const about = (kept, more = {}) => {
    const attempt = attemptWith({ form: { effective: { read: ['./'] } }, ...more });
    const facts = { ...attempt, left: { ...attempt.left, check: kept } };
    const report = reportOf(facts);
    return [report.checks.find(({ id }) => id === 'project').state, report.state, [report.warning, ...report.openPoints].filter((point) => /protected/.test(point)), detailsOf(facts).project];
  };
  const refused = { records: [...without('spawned', 'received', 'ended'), own('ended', { outcome: 'refused', code: 'quota_exceeded' })], left: NOTHING_LEFT };
  const unknown = ['The check of the protected files is incomplete, so a change of one of them could have gone unnoticed.'];
  const three = Array.from({ length: 60 }, (_, index) => ({ path: `${index}.db`, before: 'x', after: 'y' }));
  const rows = [
    [about(check()), 'PASSED', 'completed', []],
    [about(check({ ordinary: part('changed', { count: 1, first: [{ path: 'a.txt' }] }) })), 'PASSED', 'completed', []],
    [about(check({ protected: part('changed', { count: 1200, first: three }) })), 'FAILED', 'completed', ['A protected file changed, and nobody knows why. Nothing was rolled back.']],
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

test('the changes of a task may be offered only from a sealed set without a problem', () => {
  const nothing = { count: 0, first: [] };
  const same = { verdict: 'unchanged', isWhole: true, added: nothing, removed: nothing, changed: nothing };
  const withSet = (changes) => ({ version: 1, isFinal: true, written: nothing, before: null, after: null, ordinary: same, protected: same, changes });
  const sealed = { refusal: null, object: 'o', digest: 'd', files: nothing, problems: nothing, patch: null };
  const about = (check, { write = ['src/'], ...more } = {}) => {
    const attempt = attemptWith({ form: { effective: { read: ['./'], write } }, ...more });
    return reportOf({ ...attempt, left: { ...attempt.left, check } }).checks.find(({ id }) => id === 'changes')?.state;
  };
  assert.equal(about(withSet(sealed)), 'PASSED');
  assert.equal(about(withSet(sealed), { isAlive: true }), 'PASSED', 'the end is noted, and only the program is still there');
  assert.equal(about(withSet({ ...sealed, problems: { count: 1, first: [] } })), 'FAILED');
  for (const check of [null, withSet(null), withSet({ ...sealed, refusal: { code: 'c', reason: 'r' } })]) assert.equal(about(check), 'INCONCLUSIVE');
  assert.deepEqual([about(null, { records: without('ended'), isAlive: true }), about(null, { records: without('ended') })], ['NOT_RUN', 'INCONCLUSIVE']);
  assert.equal(about(withSet(null), { write: [] }), undefined);
});

test('a run is judged only when it was started and is over, and never better than what was kept about it', () => {
  const nothing = { count: 0, first: [] };
  const quiet = { verdict: 'unchanged', isWhole: true, added: nothing, removed: nothing, changed: nothing };
  const check = (more = {}) => ({ isFinal: true, before: {}, written: nothing, protected: quiet, ...more });
  const files = ['a', 'b'].map((path) => ({ path, bytes: 1, sha256: path, executable: false, git: null }));
  const project = { digest: 'v', files, leftOut: [] };
  const about = (kept, { read = ['./'], given = { project }, now, ...more } = {}) => {
    const attempt = attemptWith({ form: { effective: { read } }, given, ...more });
    const { state, judgments } = reportOf({ ...attempt, left: { ...attempt.left, check: kept }, now });
    return judgments && [state, judgments.execution, judgments.violations.state, judgments.applicability?.state ?? null, judgments.acceptance.state];
  };
  const ending = (outcome, code = outcome) => [...without('ended'), own('ended', { outcome, code })];
  const never = { state: 'refused', facts: undefined, reached: 'nothing' };
  const rows = [
    [about(check(), { now: project }), ['completed', 'succeeded', 'none', 'current', 'open']],
    [about(check()), ['completed', 'succeeded', 'none', null, 'open']],
    [about(check({ written: { count: 1, first: ['a'] } })), ['completed', 'succeeded', 'proven', null, 'rejected']],
    [about(check({ written: null })), ['completed', 'succeeded', 'unknown', null, 'blocked']],
    [about(null), ['completed', 'succeeded', 'unknown', null, 'blocked']],
    // Without the proof of the isolation nobody knows, whether there is a project or not.
    [about(check(), { given: { project, isolation: null } }), ['unknown', 'unknown', 'unknown', null, 'blocked']],
    [about(null, { read: [], given: { project: null, isolation: null } }), ['unknown', 'unknown', 'unknown', null, 'blocked']],
    [about(null, { read: [], given: { project: null }, now: null }), ['completed', 'succeeded', 'none', 'current', 'open']],
    // What agy did before the end counts, however it ended.
    ...['failed', 'stopped', 'cancelled'].map((outcome) => [about(check({ written: { count: 1, first: ['a'] } }), { records: ending(outcome) }), [outcome, outcome === 'cancelled' ? outcome : 'failed', 'proven', null, 'rejected']]),
    // Refused or cancelled before agy was asked anything; and refused after that.
    ...['refused', 'cancelled'].map((outcome) => [about(null, { records: ending(outcome), report: never }), [outcome, outcome === 'cancelled' ? outcome : 'failed', 'none', null, 'open']]),
    [about(null, { records: ending('refused'), report: { ...never, reached: 'version' } }), ['refused', 'failed', 'unknown', null, 'blocked']],
    [about(null, { records: without('ended'), left: NOTHING_LEFT }), ['unknown', 'unknown', 'unknown', null, 'blocked']],
    // Nothing to judge: it goes on, waits, or was cancelled while it waited.
    [about(null, { records: without('ended'), isAlive: true }), null],
    [about(null, { records: COMPLETED.slice(0, 1), left: NOTHING_LEFT }), null],
    [about(null, { records: [COMPLETED[0], own('cancel')], left: NOTHING_LEFT }), null],
  ];
  rows.forEach(([judged, expected], index) => assert.deepEqual(judged, expected, `row ${index}`));
  // Long lists are cut, and counted before that.
  const many = Array.from({ length: 60 }, (_, index) => ({ ...files[0], path: `f${index}` }));
  const attempt = attemptWith({ form: { effective: { read: ['./'] } }, given: { project: { ...project, files: many } } });
  const { judgments } = reportOf({ ...attempt, left: { ...attempt.left, check: check({ written: { count: 1200, first: many.map(({ path }) => path) } }) }, now: { ...project, files: [] } });
  assert.deepEqual([judgments.violations.paths, judgments.applicability.stale].map(({ count, first }) => [count, first.length]), [[1200, 50], [60, 50]]);
});

test('what is proven comes first as a warning, programs that stayed are named apart, and what nobody knows is no warning', () => {
  const nothing = { count: 0, first: [] };
  const quiet = { verdict: 'unchanged', isWhole: true, added: nothing, removed: nothing, changed: nothing };
  const left = (count, areProven = true) => ({ facts: { drain: { survivors: Array.from({ length: count }, (_, index) => ({ identity: { pid: index + 1, startedAt: 't', command: 'helper' } })), areProven, failures: [{ check: 'census' }] } }, report: { writers: 'unproven' } });
  const about = (more, kept = {}) => {
    const attempt = attemptWith({ form: { effective: { read: ['./'] } }, ...more });
    const report = reportOf({ ...attempt, left: { ...attempt.left, check: { isFinal: true, before: {}, written: nothing, protected: quiet, ...kept } } });
    assert.deepEqual(Object.keys(report).slice(0, 2), ['ok', 'warning']);
    return [report.warning, report.run.stillAtWork, report.openPoints];
  };
  const [STILL, ENDED] = [/^2 programs of this run were still at work when it had ended; run\.stillAtWork names them\./, 'Whether every program of the run has ended could not be proven.'];
  assert.deepEqual(about({}), [null, [], []]);
  const [warning, programs, points] = about(left(2));
  assert.match(warning, STILL);
  assert.deepEqual([programs, points], [[{ pid: 1, name: 'helper' }, { pid: 2, name: 'helper' }], [ENDED]]);
  // A last list that could not be read names every program that was met, and proves for none that it still runs. An earlier one says nothing about the last.
  assert.deepEqual(about(left(2, false)), [null, [], [ENDED]]);
  assert.deepEqual(about(left(60))[1].length, 50);
  // All that is proven stands in the one line, and every doubt stays an open point.
  const [all, , doubts] = about(left(2), { written: { count: 1, first: ['a'] }, protected: { ...quiet, verdict: 'changed', isWhole: false } });
  assert.match(all, new RegExp(`${STILL.source} The run wrote outside of its right, so its result is rejected\\. A protected file changed, and nobody knows why\\. Nothing was rolled back\\.$`));
  assert.deepEqual(doubts, ['The check of the protected files is incomplete, so a change of one of them could have gone unnoticed.', ENDED]);
  assert.equal(about({}, { written: null })[0], null);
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
  assert.deepEqual(detailsOf(attemptWith({ left: NOTHING_LEFT })), { delivered: null, native: null, output: null, changes: null, project: null });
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
