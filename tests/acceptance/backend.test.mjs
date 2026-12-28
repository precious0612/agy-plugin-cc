// SPDX-License-Identifier: Apache-2.0
/** @file Checks what a caller learns about agy itself: how each of its parts stands, at which one a task ended, and that nothing was tried for that without a notice. */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { placeOf } from '../../plugins/agy/scripts/lib/diagnosis.mjs';
import { REMEDIES } from '../../plugins/agy/scripts/lib/refusal.mjs';
import { ENDS, reportOf } from '../../plugins/agy/scripts/lib/task-report.mjs';
import { waitFor } from '../helpers.mjs';
import { asked, callerAt, replying, served } from '../operations-stage.mjs';
import { answering, seenBy } from '../run-stage.mjs';
import { nameOf } from './requirements.mjs';

const PARTS = ['program', 'folder', 'rules', 'session', 'loopback', 'sign_in', 'service'];
const statesOf = ({ parts }) => Object.fromEntries(parts.map(({ part, state }) => [part, state]));
const every = (state) => Object.fromEntries(PARTS.map((part) => [part, state]));
const startsOf = (place) => { const { probes, lists, runs } = seenBy(place); return [probes, lists, runs]; };
// It ends before its first message, so it never gets the text. After that message nobody could tell.
const failing = (line) => answering(`console.error(${JSON.stringify(line)}); process.exit(1);`);
const LOOPBACK = 'Error: listen tcp 127.0.0.1:0: bind: operation not permitted';

test(nameOf('A12-01'), async (t) => {
  const place = served(t, { script: replying("'Done.'") });
  const [description, check] = [await place.call('describe', {}), await place.call('check', { request: asked() })];
  assert.deepEqual([description.backend.parts.map(({ part }) => part), statesOf(description.backend), statesOf(check.backend)], [PARTS, every('NOT_RUN'), every('NOT_RUN')]);
  assert.ok(description.backend.parts.every(({ about }) => about.length > 0));
  assert.deepEqual([check.state.status, startsOf(place)], ['PASSED', [0, 0, 0]], 'the state of the plugin stands apart, and nothing was started for the answer');
  const report = await place.through({});
  assert.deepEqual([report.state, statesOf(report.backend), report.backend.version, report.place], ['completed', every('PASSED'), '1.6.4', null]);
});

test(nameOf('A12-02'), async (t) => {
  const blocked = served(t, { script: failing(LOOPBACK) });
  const report = await blocked.through({});
  assert.deepEqual([report.code, report.place], ['sandbox_blocked', { stage: 'loopback', actor: 'agy', resource: 'a local connection of this machine', operation: 'listen' }]);
  assert.deepEqual([report.effects.recorded, report.effects.taskRan, report.effects.textReached], [true, true, 'no']);
  // Before anything was written down, the refusal itself says so.
  rmSync(blocked.token);
  const refused = await blocked.submit();
  assert.deepEqual([refused.code, refused.place, refused.thisCall], ['sign_in_needed', { stage: 'folder', actor: 'component', resource: 'the folder that the plugin keeps for agy', operation: 'read' }, { recorded: false, taskRan: false, textReached: 'no' }]);
  const { backend } = await blocked.call('check', { request: asked() });
  assert.deepEqual([backend.status, statesOf(backend)], ['BLOCKED', { ...every('NOT_RUN'), folder: 'FAILED' }]);
  // What only the plugin cannot do says nothing about agy.
  const closed = served(t);
  chmodSync(closed.data, 0o500);
  const unwritable = await closed.submit();
  chmodSync(closed.data, 0o700);
  assert.deepEqual([unwritable.code, unwritable.place.stage, unwritable.place.actor, startsOf(closed)], ['state_unavailable', 'records', 'component', [0, 0, 0]]);
  // An end without a cause leaves open what nobody saw.
  const silent = await served(t, { script: answering('first(); process.exit(7);') }).through({});
  assert.deepEqual([silent.code, silent.place.stage, statesOf(silent.backend)], ['agent_error', 'run', { ...every('INCONCLUSIVE'), program: 'PASSED', folder: 'PASSED', rules: 'PASSED' }]);
});

test(nameOf('A12-03'), async (t) => {
  const proven = { program: 'PASSED', folder: 'PASSED', rules: 'PASSED' };
  const denied = 'open /x/agy/tasks/k/antigravity-cli/conversations/c.db: permission denied';
  const cases = [
    [failing(LOOPBACK), 'sandbox_blocked', { ...every('NOT_RUN'), ...proven, session: 'INCONCLUSIVE', loopback: 'FAILED' }, [1, 1, 1]],
    [failing(denied), 'session_denied', { ...every('NOT_RUN'), ...proven, session: 'FAILED' }, [1, 1, 1]],
    // The same refusal already at the question for the rules: the task itself never starts.
    [answering('', `if (argv.includes('/permissions')) { console.error(${JSON.stringify(LOOPBACK)}); process.exit(1); }`), 'sandbox_blocked', { ...every('NOT_RUN'), program: 'PASSED', folder: 'INCONCLUSIVE', rules: 'INCONCLUSIVE', loopback: 'FAILED' }, [1, 1, 0]],
  ];
  for (const [script, code, states, starts] of cases) {
    const place = served(t, { script });
    const report = await place.through({});
    assert.deepEqual([report.code, statesOf(report.backend), startsOf(place)], [code, states, starts], code);
    assert.ok(report.remedy.length > 0 && !/sandbox_retry|profile|unsandboxed|disable/i.test(report.remedy), report.remedy);
  }
  // A folder of agy that is closed is no fault of the records of the plugin, and agy does not start for it.
  const place = served(t);
  mkdirSync(join(place.data, 'agy', 'tasks'), { mode: 0o500 });
  const report = await place.through({});
  chmodSync(join(place.data, 'agy', 'tasks'), 0o700);
  assert.deepEqual([report.state, report.code, report.place.stage, statesOf(report.backend), startsOf(place)], ['refused', 'agy_folder_unavailable', 'folder', { ...every('NOT_RUN'), folder: 'FAILED' }, [0, 0, 0]]);
  assert.deepEqual([report.effects.recorded, report.effects.taskRan, report.effects.textReached, (await place.call('check', { request: asked() })).state.status], [true, false, 'no', 'PASSED']);
});

test(nameOf('S1-20'), async (t) => {
  const place = served(t, { script: replying("'Done.'") });
  const task = { id: 'mine' };
  for (const [name, input] of [['describe', {}], ['check', { request: asked() }], ['status', {}], ['status', { task }], ['wait', { task, seconds: 0 }], ['result', { task }], ['cancel', { task }]]) await place.call(name, input);
  // The questions for the version and for the rules start agy as well. Without a notice nobody asks them.
  assert.equal((await place.call('start', { request: asked() }, { say: null })).code, 'notice_missing');
  assert.deepEqual([startsOf(place), place.said.length], [[0, 0, 0], 0]);
  const seen = [];
  const say = async (text) => { seen.push(startsOf(place)); return place.say(text); };
  assert.equal((await place.submit({ task }, { say })).ok, true);
  assert.equal((await place.call('wait', { task, seconds: 60 })).state, 'completed');
  assert.deepEqual([seen, startsOf(place)], [[[0, 0, 0]], [1, 1, 1]], 'the notice came first, and one task asks each question once');
  assert.equal((await place.submit({ probe: true })).code, 'invalid_request');
});

test('a run that goes on or was cancelled early says of each part only what is known at that moment', async (t) => {
  // It confirms the text and then waits for the end of the test.
  const busy = served(t, { script: answering(`first(); process.stdin.once('data', () => emit({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } })); setInterval(() => {}, 1000);`) });
  const { task } = await busy.submit();
  await waitFor(async () => (await busy.call('status', { task })).effects.textReached === 'yes');
  const running = await busy.call('status', { task });
  assert.deepEqual([running.state, running.backend.version, statesOf(running.backend)], ['running', '1.6.4', { ...every('PASSED'), sign_in: 'INCONCLUSIVE', service: 'INCONCLUSIVE' }]);
  await busy.call('cancel', { task });
  await busy.call('wait', { task, seconds: 60 });
  // Cancelled while agy was asked for its rules: the task itself never began.
  const early = served(t, { script: answering('', "if (argv.includes('/permissions')) await new Promise((done) => setTimeout(done, 1500));") });
  const started = await early.submit();
  await waitFor(() => startsOf(early)[1] === 1);
  await early.call('cancel', { task: started.task });
  const report = await early.call('wait', { task: started.task, seconds: 60 });
  assert.deepEqual([report.state, report.effects.taskRan, startsOf(early)], ['cancelled', false, [1, 1, 0]]);
  assert.deepEqual(statesOf(report.backend), { ...every('NOT_RUN'), program: 'PASSED', folder: 'PASSED', rules: 'PASSED' });
});

test('a refused call speaks for itself alone and never for an attempt that already ran', async (t) => {
  const place = served(t, { files: { 'a.txt': 'a' } });
  const same = { task: { id: 'mine' }, rights: { read: ['./'] } };
  assert.equal((await place.through(same)).state, 'completed');
  place.declare({ limits: {} });
  const late = await callerAt(place).submit(same);
  assert.deepEqual([late.code, late.effects, late.thisCall], ['right_not_granted', undefined, { recorded: false, taskRan: false, textReached: 'no' }]);
  // A second call that shows its notice while the first one starts the attempt finds it as that one left it, even when there is no room for two.
  const both = served(t, { files: { 'a.txt': 'a' } });
  const first = {};
  const say = async (text) => {
    first.started ??= await both.submit(same);
    first.report = await both.call('wait', { task: first.started.task, seconds: 60 });
    return both.say(text);
  };
  const second = await both.submit(same, { say });
  assert.deepEqual([second.ok, second.isNew, second.state, second.effects.taskRan, second.effects.textReached, startsOf(both)], [true, false, 'completed', true, 'yes', [1, 1, 1]]);
});

test('a start of agy that could not be recorded is still reported as one', () => {
  const own = (kind, more = {}) => ({ kind, form: 'd', at: 0, attempt: 1, ...more });
  const report = reportOf({
    form: { digest: 'd', task: { id: 'mine', attempt: 1 }, options: {}, limits: {}, commands: [], omitted: [], effective: { read: [] } },
    records: [own('notice', { channel: 'c' }), own('release'), own('begun'), own('ended', { outcome: 'refused', code: 'not_recorded' })],
    isAlive: false,
    isVerified: true,
    left: { status: 'valid', content: { given: null, report: { state: 'ran', reached: 'task', version: '1.6.4', facts: { promptSent: false, pluginStop: { reason: 'not_recorded' } }, foreign: null, writers: 'stopped' } } },
    timeOf: String,
  });
  assert.deepEqual([report.place.stage, report.effects.taskRan, report.effects.textReached], ['records', true, 'no']);
  assert.deepEqual(statesOf(report.backend), { ...every('INCONCLUSIVE'), program: 'PASSED', folder: 'PASSED', rules: 'PASSED' });
});

test('every way to end names its place, and no code stands at two of them', () => {
  for (const code of [...Object.keys(REMEDIES), ...Object.keys(ENDS)]) {
    const place = placeOf(code);
    assert.deepEqual(Object.keys(place ?? {}), ['stage', 'actor', 'resource', 'operation'], code);
  }
  assert.equal(placeOf('nothing_like_this'), null);
});
