// SPDX-License-Identifier: Apache-2.0
/** @file Checks the gate rule slot `7:gate_abandoned` and the gate state rule through the outcome dispatcher. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as outcomeGate from '../plugins/agy/scripts/lib/outcome-gate.mjs';
import * as outcomeReview from '../plugins/agy/scripts/lib/outcome-review.mjs';
import { RULE_TABLES, classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';

const runFacts = () => ({
  exit: { code: null, signal: 'SIGTERM', spawnError: null },
  conversationId: 'c-1',
  resultStatus: null,
  rawResultStatus: null,
  finishedReason: null,
  structuredOutput: null,
  response: null,
  schemaEchoed: false,
  denials: [],
  agyError: null,
  decodeFailures: 0,
  unknownEvents: 0,
  stderrTail: '',
  agyVersion: '1.5.25',
  drain: null,
  usage: null,
});

const gateInput = (supervisionFacts, jobFacts = { cancelRequested: false }) => ({
  kind: 'gate',
  request: { kind: 'gate' },
  runFacts: runFacts(),
  supervisionFacts,
  jobFacts,
  expectation: { schema: null },
});

test('review rule 7 (gate): gate_abandoned follows the startup matches, precedes stalled, fails', () => {
  const slots = RULE_TABLES.gate.map(([slot]) => slot);
  const at = slots.indexOf('7:gate_abandoned');
  assert.ok(at > slots.indexOf('7:startup_timeout'));
  assert.ok(at < slots.indexOf('7:supervision'));
  assert.equal(RULE_TABLES.review.some(([slot]) => slot === '7:gate_abandoned'), false);
  assert.equal(outcomeGate.ACTIVE, true);
  const waiterStop = { stop: { trigger: 'gate_abandoned', phase: 'after_prompt', source: 'waiter', at: '2026-12-10T10:00:00.000Z', signals: [] } };
  const classified = classifyJob(gateInput(waiterStop));
  assert.equal(classified.slot, '7:gate_abandoned');
  assert.deepEqual(classified.outcome, { state: 'failed', failureClass: 'gate_abandoned', schemaErrors: [] });
  assert.equal(classifyJob(gateInput({ stopReason: 'waiter_gone' })).outcome.failureClass, 'gate_abandoned');
});

test('the gate slot never matches a cancel, another stop or another kind', () => {
  const waiterStop = { stop: { trigger: 'gate_abandoned', source: 'waiter' } };
  assert.equal(outcomeGate.matchSlot('gate', '7:gate_abandoned', gateInput(waiterStop, { cancelRequested: true })), null);
  assert.equal(outcomeGate.matchSlot('gate', '7:gate_abandoned', gateInput({ stop: { trigger: 'stalled', source: 'quiet' } })), null);
  assert.equal(outcomeGate.matchSlot('review', '7:gate_abandoned', { ...gateInput(waiterStop), kind: 'review' }), null);
  assert.equal(outcomeGate.matchSlot('gate', '7:supervision', gateInput(waiterStop)), null);
  assert.deepEqual(outcomeGate.notices('gate', gateInput(waiterStop), { state: 'failed', failureClass: 'gate_abandoned', schemaErrors: [] }), []);
});

test('gate job states take the review state column: a gate run that starts an agy subagent ends degraded', () => {
  const match = { failureClass: 'fanout_unverified' };
  assert.equal(outcomeGate.stateFor('5a', match, gateInput(null)), 'degraded');
  for (const slot of ['6', '9', '10', '11', '8:timeout']) assert.equal(outcomeGate.stateFor(slot, match, gateInput(null)), outcomeReview.stateFor(slot, match, gateInput(null)), slot);
});
