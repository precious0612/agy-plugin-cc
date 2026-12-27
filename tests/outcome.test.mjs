// SPDX-License-Identifier: Apache-2.0
/** @file Checks when an answer of agy counts: only without any fault, and with the first fault named in a fixed order. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { faultOf } from '../plugins/agy/scripts/lib/outcome.mjs';
import { preparedFrom } from '../plugins/agy/scripts/lib/templates.mjs';
import { forAll } from './generators.mjs';

const SCHEMA = JSON.parse(preparedFrom('review', '').outputSchema);
const REVIEW = { verdict: 'approve', summary: 'No problems.', findings: [], next_steps: [] };
const DENIAL = { source: 'step', kind: 'deny_rule', stepIndex: 3, text: 'Matches user-configured deny rule.' };

const facts = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null }, resultStatus: 'success', finishedReason: null, structuredOutput: REVIEW, response: null, denials: [], agyError: null, ...overrides,
});
const faultWith = (overrides, schema = SCHEMA) => faultOf(facts(overrides), schema);

test('an answer counts only with exit 0, success, no denial, the demanded form and a content', () => {
  assert.deepEqual([faultWith(), faultWith({ response: 'done', structuredOutput: null }, null), faultWith({}, null)], [null, null, null]);
  for (const structuredOutput of [null, { ...REVIEW, verdict: 'maybe' }]) assert.equal(faultWith({ structuredOutput, response: 'text' }), 'schema_invalid');
  for (const response of [null, undefined, '', ' \n']) assert.equal(faultWith({ response, structuredOutput: null }, null), 'no_answer');
});

test('a failed exit or status comes before a denial, and a denial before the form', () => {
  const broken = { denials: [DENIAL], structuredOutput: null };
  const cases = [
    [{ exit: { code: 1, signal: null } }, 'agent_error'], [{ exit: { code: 0, signal: null, spawnError: 'EAGAIN' } }, 'agent_error'], [{ exit: { code: 2, signal: null } }, 'usage_error'], [{ exit: { code: null, signal: 'SIGTERM' } }, 'interrupted'],
    [{ resultStatus: 'error' }, 'agent_error'], [{ resultStatus: 'cancelled' }, 'interrupted'], [{ resultStatus: null }, 'incomplete_run'], [{ resultStatus: 'waiting' }, 'incomplete_run'],
    [{ finishedReason: 'print_timeout' }, 'timeout'], [{ finishedReason: 'interrupted' }, 'interrupted'], [{ finishedReason: 'error' }, 'agent_error'], [{ finishedReason: 'novel_reason' }, 'incomplete_run'], [{ agyError: 'AGY_ERROR {}' }, 'agent_error'], [{}, 'soft_denied'],
  ];
  for (const [overrides, fault] of cases) assert.equal(faultWith({ ...broken, ...overrides }), fault, JSON.stringify(overrides));
});

test('no combination of facts counts with any fault in it', () => {
  forAll(500, 11, (random) => {
    const pick = (values) => values[Math.floor(random() * values.length)];
    const run = facts({
      exit: pick([{ code: 0, signal: null }, { code: 1, signal: null }, { code: 2, signal: null }, { code: null, signal: 'SIGINT' }]),
      resultStatus: pick(['success', 'success', 'error', 'cancelled', 'waiting', null]),
      finishedReason: pick([null, null, 'interrupted', 'print_timeout', 'error', 'unknown']),
      denials: random() < 0.7 ? [] : [DENIAL],
      structuredOutput: pick([REVIEW, null, { verdict: 'approve' }]),
    });
    const counts = run.exit.code === 0 && run.resultStatus === 'success' && run.finishedReason === null && run.denials.length === 0 && run.structuredOutput === REVIEW;
    assert.equal(faultOf(run, SCHEMA) === null, counts);
  });
});
