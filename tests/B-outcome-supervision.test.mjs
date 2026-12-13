// SPDX-License-Identifier: Apache-2.0
/** @file Checks the supervision rule slots 1a, 1b, 5a, 6 and 7 and their notices in the rule tables of every job kind. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RULE_TABLES, classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { ACTIVE, SLOTS, matchSlot, notices } from '../plugins/agy/scripts/lib/outcome-supervision.mjs';
import { forAll } from './generators.mjs';

const RUN = { exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', finishedReason: 'interrupted', structuredOutput: null, denials: [], agyError: null, response: null };
const input = (kind, { runFacts = RUN, supervisionFacts = null, jobFacts = {} } = {}) => ({
  kind,
  request: { kind },
  runFacts,
  supervisionFacts,
  jobFacts: { cancelRequested: false, ...jobFacts },
  expectation: { schema: null },
});
const stop = (trigger, phase = 'after_prompt') => ({ trigger, phase, source: 'quiet', at: '2026-12-09T00:00:00.000Z', signals: [] });
const waited = (bound) => ({ jobClass: 'review', stop: null, leaseWait: { bound, exceeded: true, waitedMs: 2000, boundMs: 2000, wanted: 'run-slot', holders: ['review-x'] }, deadlines: null, quiet: null, survivors: 0 });
const fanout = { census: [{ name: 'invoke_subagent', toolClass: 'fanout', count: 1, done: 1, open: 0, errors: 0 }] };

test('the supervision module is active and owns its slots in the tables', () => {
  assert.equal(ACTIVE, true);
  for (const slot of SLOTS) assert.ok(Object.values(RULE_TABLES).some((table) => table.some(([entry]) => entry === slot)), slot);
});

test('review rule 1a: a gate job without a run slot in 2 s and without cancel.json: parallel_cap', () => {
  const decided = classifyJob(input('gate', { runFacts: null, supervisionFacts: waited('gate_slot') }));
  assert.deepEqual([decided.slot, decided.outcome.state, decided.outcome.failureClass], ['1a', 'failed', 'parallel_cap']);
  assert.equal(matchSlot('gate', '1a', input('gate', { runFacts: null, supervisionFacts: waited('gate_slot'), jobFacts: { cancelRequested: true } })), null, 'a cancel decides instead');
  assert.equal(matchSlot('gate', '1a', input('gate', { supervisionFacts: waited('gate_slot') })), null, 'an agy run rules the slot out');
});

test('review rule 1b: review lease waits past the queue bound, no cancel.json: preparation_failed', () => {
  const decided = classifyJob(input('review', { runFacts: null, supervisionFacts: waited('queue') }));
  assert.deepEqual([decided.slot, decided.outcome.state, decided.outcome.failureClass], ['1b', 'failed', 'preparation_failed']);
  assert.equal(matchSlot('review', '1b', input('review', { runFacts: null, supervisionFacts: waited('gate_slot') })), null);
  assert.equal(matchSlot('review', '1b', input('review', { runFacts: null, supervisionFacts: { ...waited('queue'), leaseWait: { ...waited('queue').leaseWait, exceeded: false } } })), null);
});

test('review rule 5a: a DONE or open fan-out step with a valid ReviewResult answers fanout_unverified', () => {
  const facts = { ...RUN, ...fanout };
  assert.deepEqual(matchSlot('review', '5a', input('review', { runFacts: facts, jobFacts: { validReviewResult: true } })), { failureClass: 'fanout_unverified' });
  assert.equal(matchSlot('review', '5a', input('review', { runFacts: facts })), null, 'without a valid ReviewResult the slot leaves the run to rule 10');
  assert.equal(matchSlot('review', '5a', input('review', { runFacts: RUN, jobFacts: { validReviewResult: true } })), null);
  const open = { census: [{ name: 'invoke_subagent', toolClass: 'fanout', count: 1, done: 0, open: 1, errors: 0 }] };
  assert.ok(matchSlot('gate', '5a', input('gate', { runFacts: { ...RUN, ...open }, jobFacts: { validReviewResult: true } })));
});

for (const kind of ['review', 'gate', 'task', 'seed']) {
  test(`${kind} rule 6 (supervision slot): cancel.json answers cancelled; a fan-out match becomes a qualification`, () => {
    const decided = classifyJob(input(kind, { runFacts: { ...RUN, ...fanout }, jobFacts: { cancelRequested: true, validReviewResult: true } }));
    assert.deepEqual([decided.slot, decided.outcome.state, decided.outcome.failureClass], ['6', 'cancelled', null]);
    // WHY: review and gate fan-out (rule 5a) and seed fan-out (seed rule 4) are safety findings; the task table has no fan-out rule.
    const fanoutKind = kind !== 'task';
    assert.deepEqual(decided.outcome.qualifications ?? [], fanoutKind ? ['fanout_unverified'] : []);
    const beforeAgy = classifyJob(input(kind, { runFacts: null, supervisionFacts: waited(kind === 'gate' ? 'gate_slot' : 'queue'), jobFacts: { cancelRequested: true } }));
    assert.deepEqual([beforeAgy.slot, beforeAgy.outcome.state], ['6', 'cancelled'], 'a cancel during a lease wait ends cancelled');
  });

  test(`${kind} rule 7 (supervision slot): stalled, timeout or workspace_removed before the result line`, () => {
    for (const trigger of ['stalled', 'timeout', 'workspace_removed']) {
      const decided = classifyJob(input(kind, { supervisionFacts: { ...waited('queue'), leaseWait: null, stop: stop(trigger) } }));
      assert.deepEqual([decided.slot, decided.outcome.failureClass], ['7:supervision', trigger], trigger);
    }
    for (const trigger of ['cancel', 'gate_abandoned', 'startup', 'result_wait', 'root_vanished']) {
      assert.equal(matchSlot(kind, '7:supervision', input(kind, { supervisionFacts: { stop: stop(trigger) } })), null, trigger);
    }
    const afterResult = classifyJob(input(kind, { supervisionFacts: { stop: stop('stalled', 'after_result'), survivors: 0 } }));
    assert.notEqual(afterResult.slot, '7:supervision', 'a stop after the result keeps the class of the result');
    assert.ok(afterResult.notices.some((notice) => notice.id === 'stop_after_result'));
  });
}

test('the notices name a result-to-exit stop and drain survivors and never change the state', () => {
  const outcome = { state: 'completed', failureClass: null, schemaErrors: [] };
  assert.deepEqual(notices('review', input('review', { supervisionFacts: { stop: stop('result_wait', 'after_result'), survivors: 2 } }), outcome), [
    { id: 'result_wait_stop' },
    { id: 'drain_survivors', params: { count: 2 } },
  ]);
  assert.deepEqual(notices('task', input('task'), outcome), []);
});

test('across generated fact combinations the supervision slots match only as their rules say', () => {
  const triggers = ['cancel', 'stalled', 'timeout', 'workspace_removed', 'gate_abandoned', 'startup', 'result_wait', 'root_vanished'];
  const phases = ['before_prompt', 'after_prompt', 'after_result'];
  forAll(1500, 61, (random) => {
    const pick = (values) => values[Math.floor(random() * values.length)];
    const kind = pick(['review', 'gate', 'task', 'seed']);
    const cancel = random() < 0.3;
    const withRun = random() < 0.6;
    const bound = pick(['queue', 'gate_slot', null]);
    const supervisionFacts = {
      stop: random() < 0.5 ? stop(pick(triggers), pick(phases)) : null,
      leaseWait: bound ? { bound, exceeded: random() < 0.7, waitedMs: 1, boundMs: 1, wanted: 'run-slot', holders: [] } : null,
      survivors: 0,
    };
    const given = input(kind, { runFacts: withRun ? RUN : null, supervisionFacts, jobFacts: { cancelRequested: cancel } });
    assert.equal(Boolean(matchSlot(kind, '6', given)), cancel);
    const leaseMatch = Boolean(matchSlot(kind, '1b', given));
    assert.equal(leaseMatch, !withRun && !cancel && bound === 'queue' && supervisionFacts.leaseWait.exceeded);
    const seven = matchSlot(kind, '7:supervision', given);
    const expected = supervisionFacts.stop && ['stalled', 'timeout', 'workspace_removed'].includes(supervisionFacts.stop.trigger) && supervisionFacts.stop.phase !== 'after_result';
    assert.equal(Boolean(seven), Boolean(expected));
    const decided = classifyJob(given);
    if (cancel) assert.equal(decided.outcome.state, 'cancelled');
    else assert.notEqual(decided.outcome.state, 'completed');
  });
});
