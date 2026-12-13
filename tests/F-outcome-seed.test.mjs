// SPDX-License-Identifier: Apache-2.0
/** @file Checks the seed rule slots against the X1 to X12 end states that the seed slots decide, and the generative seed safety rules. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { toEvent, toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { RULE_TABLES, classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import * as seedRules from '../plugins/agy/scripts/lib/outcome-seed.mjs';
import { forAll } from './generators.mjs';
import { FIXTURES } from './helpers.mjs';

const CONVERSATION = '00000000-0000-4000-8000-0000000000aa';

// WHY: X1 is the recorded SP-11S run, decoded by the plugin's own codec, so the slots see the facts that a real seed yields.
const recordedFacts = () => {
  const scenario = JSON.parse(readFileSync(join(FIXTURES, '1.5.25', 'seed-sp11s.json'), 'utf8'));
  const lines = scenario.stream.map((event) => JSON.stringify(event).replaceAll('${CONVERSATION_ID}', CONVERSATION).replaceAll('${CWD}', '/repo'));
  const events = [...lines.map(toEvent), ...scenario.stderr.split('\n').filter(Boolean).map((text) => ({ kind: 'notice', class: 'other', text }))];
  return { ...toFacts({ events, exit: { code: scenario.exit, signal: null }, decodeFailures: 0, stderrTail: scenario.stderr, agyVersion: '1.5.25', drain: null }), toolSteps: [], subagents: [] };
};

const step = (name, toolClass, lastState, open = false) => ({ stepIndex: 2, name, toolClass, lastState, open, path: null });

const classifySeed = (runFacts, jobFacts = { cancelRequested: false }, supervisionFacts = null) =>
  classifyJob({ kind: 'seed', request: {}, runFacts, supervisionFacts, jobFacts, expectation: { schema: null } });

const expectOutcome = (classification, state, failureClass) => {
  assert.equal(classification.outcome.state, state);
  assert.equal(classification.outcome.failureClass, failureClass);
};

test('the seed rule module is active and answers only seed jobs', () => {
  assert.equal(seedRules.ACTIVE, true);
  assert.equal(seedRules.matchSlot('review', '12', { runFacts: recordedFacts(), jobFacts: {} }), null);
  assert.deepEqual(seedRules.notices('seed', {}, {}), []);
});

test('X1 and seed rule 12: the recorded SP-11S run with one sentence and no tool step ends completed', () => {
  const classification = classifySeed(recordedFacts());
  expectOutcome(classification, 'completed', null);
  assert.equal(classification.slot, '12');
});

test('seed rule 12: a clean SUCCESS without a conversation id fails with incomplete_run', () => {
  expectOutcome(classifySeed({ ...recordedFacts(), conversationId: null }), 'failed', 'incomplete_run');
});

test('X2 and seed rule 5: a read_file or write_file step that reached DONE or stayed open fails with seed_tool_action', () => {
  for (const toolStep of [step('view_file', 'read', 'done'), step('write_to_file', 'effect', 'done'), step('run_command', 'effect', 'active', true), step('mystery', 'unknown', 'done')]) {
    expectOutcome(classifySeed({ ...recordedFacts(), toolSteps: [toolStep] }), 'failed', 'seed_tool_action');
  }
  const census = [{ name: 'view_file', toolClass: 'read', count: 1, done: 1, open: 0, errors: 0 }];
  expectOutcome(classifySeed({ ...recordedFacts(), census }), 'failed', 'seed_tool_action');
});

test('X3 and seed rule 9: a denied step in ERROR, then a response, ends degraded with soft_denied; without a response it fails', () => {
  const denied = {
    ...recordedFacts(),
    toolSteps: [step('view_file', 'read', 'error')],
    denials: [{ source: 'step', kind: 'deny_rule', stepIndex: 2, tool: 'view_file', text: 'denied by deny rule read_file(*)' }],
  };
  expectOutcome(classifySeed(denied), 'degraded', 'soft_denied');
  expectOutcome(classifySeed({ ...denied, response: '' }), 'failed', 'soft_denied');
});

test('X4 and seed rule 4: a step with subagent_info or a reached fan-out step fails with fanout_unverified before rule 5', () => {
  const subagent = { stepIndex: 3, type: 'browser', role: null, workspaces: [] };
  expectOutcome(classifySeed({ ...recordedFacts(), subagents: [subagent] }), 'failed', 'fanout_unverified');
  expectOutcome(classifySeed({ ...recordedFacts(), toolSteps: [step('invoke_subagent', 'fanout', 'done'), step('view_file', 'read', 'done')] }), 'failed', 'fanout_unverified');
});

test('X5 and seed rule 11: SUCCESS with an empty response fails with empty_response', () => {
  for (const response of ['', '   \n', null]) expectOutcome(classifySeed({ ...recordedFacts(), response }), 'failed', 'empty_response');
});

test('X6: status WAITING fails with incomplete_run', () => {
  expectOutcome(classifySeed({ ...recordedFacts(), resultStatus: 'waiting', rawResultStatus: 'WAITING' }), 'failed', 'incomplete_run');
});

test('seed rule 8 without K7 or billing: a failed end signal fails with the class of the end signal', () => {
  expectOutcome(classifySeed({ ...recordedFacts(), exit: { code: 1, signal: null, spawnError: null } }), 'failed', 'agent_error');
  expectOutcome(classifySeed({ ...recordedFacts(), finishedReason: 'print_timeout' }), 'failed', 'timeout');
  expectOutcome(classifySeed({ ...recordedFacts(), exit: { code: null, signal: 'SIGINT', spawnError: null } }), 'failed', 'interrupted');
});

test('X11 and seed rule 0: a newer ledger number under the transfer lease fails with transfer_superseded before rule 1', () => {
  const newer = { cancelRequested: false, transfer: { ledgerNumberAtPreview: 1, newestLedgerNumber: 2 }, preparation: { failureClass: 'preparation_failed', message: 'x' } };
  const classification = classifySeed(null, newer);
  expectOutcome(classification, 'failed', 'transfer_superseded');
  assert.equal(classification.slot, '0');
  expectOutcome(classifySeed(null, { cancelRequested: false, preparation: { failureClass: 'transfer_superseded', message: 'newer' } }), 'failed', 'transfer_superseded');
  expectOutcome(classifySeed(null, { cancelRequested: false, transfer: { ledgerNumberAtPreview: 2, newestLedgerNumber: 2 }, preparation: { failureClass: 'preparation_failed', message: 'x' } }), 'failed', 'preparation_failed');
});

test('seed rule 1: a lease wait beyond the queue bound or a preparation failure fails with its class, and a cancel or a preflight refusal does not match', () => {
  const wait = { leaseWait: { bound: 'queue', exceeded: true, waitedMs: 400_000, boundMs: 360_000, wanted: 'run-slot', holders: [] } };
  const classification = classifySeed(null, { cancelRequested: false }, wait);
  expectOutcome(classification, 'failed', 'preparation_failed');
  assert.equal(classification.slot, '1');
  assert.equal(seedRules.matchSlot('seed', '1', { runFacts: null, jobFacts: { cancelRequested: true }, supervisionFacts: wait }), null);
  assert.equal(seedRules.matchSlot('seed', '1', { runFacts: null, jobFacts: { cancelRequested: false, preflight: { refused: true } }, supervisionFacts: null }), null);
  expectOutcome(classifySeed(null, { cancelRequested: false, preparation: { failureClass: 'preparation_failed', message: 'digest' } }), 'failed', 'preparation_failed');
});

test('K8 and K9 have no seed case: the seed table has no K8 slot and no schema slot', () => {
  const slots = RULE_TABLES.seed.map(([slot]) => slot);
  assert.ok(!slots.includes('9:K8') && !slots.includes('10:K8'));
  assert.ok(!slots.some((slot) => slot.startsWith('10') && slot !== '10:billing'));
});

test('stateFor gives degraded only to a denial with a response and completed only to a slot-12 match without a class', () => {
  const withResponse = { runFacts: { response: 'ok' } };
  assert.equal(seedRules.stateFor('9', { failureClass: 'soft_denied' }, withResponse), 'degraded');
  assert.equal(seedRules.stateFor('9', { failureClass: 'soft_denied' }, { runFacts: { response: ' ' } }), 'failed');
  assert.equal(seedRules.stateFor('12', { failureClass: null }, withResponse), 'completed');
  for (const slot of ['0', '1', '4', '5', '11', '2:agent_error', '7:supervision', '8:incomplete_run']) assert.equal(seedRules.stateFor(slot, { failureClass: 'x' }, withResponse), 'failed');
});

test('generated runs: no completed seed has a reached tool step, a subagent, a denial or a missing conversation id', () => {
  const pick = (random, values) => values[Math.floor(random() * values.length)];
  forAll(500, 33, (random) => {
    const base = recordedFacts();
    const facts = {
      ...base,
      exit: pick(random, [{ code: 0, signal: null, spawnError: null }, { code: 1, signal: null, spawnError: null }]),
      resultStatus: pick(random, ['success', 'success', 'waiting', 'error']),
      response: pick(random, ['Acknowledged.', '', null]),
      conversationId: pick(random, [CONVERSATION, null]),
      toolSteps: random() < 0.5 ? [] : [step('t', pick(random, ['read', 'effect', 'fanout', 'unknown']), pick(random, ['done', 'error', 'active']), random() < 0.3)],
      subagents: random() < 0.2 ? [{ stepIndex: 1, type: null, role: null, workspaces: [] }] : [],
      denials: random() < 0.2 ? [{ source: 'step', kind: 'deny_rule', text: 'deny rule' }] : [],
    };
    const { outcome } = classifySeed(facts);
    if (outcome.state === 'completed') {
      assert.ok(facts.toolSteps.every((s) => s.lastState === 'error' && !s.open));
      assert.equal(facts.subagents.length, 0);
      assert.equal(facts.denials.length, 0);
      assert.ok(facts.conversationId);
      assert.ok(facts.response && facts.response.trim());
    }
  });
});
