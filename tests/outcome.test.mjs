// SPDX-License-Identifier: Apache-2.0
/** @file Checks the minimal outcome policy: four facts for completed, and the order exit or status, denial, schema. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { classify } from '../plugins/agy/scripts/lib/outcome.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { forAll } from './generators.mjs';

const SCHEMA = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'schemas', 'review-output.schema.json'), 'utf8'));
const REVIEW = { verdict: 'approve', summary: 'No problems.', findings: [], next_steps: [] };
const DENIAL = { source: 'step', kind: 'deny_rule', stepIndex: 3, text: 'Matches user-configured deny rule.' };

const facts = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null },
  resultStatus: 'success',
  finishedReason: null,
  structuredOutput: REVIEW,
  denials: [],
  agyError: null,
  ...overrides,
});

const classOf = (overrides, expectation = { schema: SCHEMA }) => classify(facts(overrides), expectation).failureClass;

test('a run completes only with exit 0, SUCCESS, no denial and schema-valid output', () => {
  assert.deepEqual(classify(facts(), { schema: SCHEMA }), { state: 'completed', failureClass: null, schemaErrors: [] });
});

test('a failed exit or status wins over a denial and a schema failure', () => {
  const broken = { denials: [DENIAL], structuredOutput: null };
  assert.equal(classOf({ ...broken, exit: { code: 1, signal: null } }), 'agent_error');
  assert.equal(classOf({ ...broken, exit: { code: 2, signal: null } }), 'usage_error');
  assert.equal(classOf({ ...broken, exit: { code: null, signal: 'SIGTERM' } }), 'interrupted');
  assert.equal(classOf({ ...broken, resultStatus: 'error' }), 'agent_error');
  assert.equal(classOf({ ...broken, resultStatus: null }), 'incomplete_run');
  assert.equal(classOf({ ...broken, resultStatus: 'success', finishedReason: 'print_timeout' }), 'timeout');
  assert.equal(classOf({ ...broken, finishedReason: 'novel_reason' }), 'incomplete_run');
  assert.equal(classOf({ ...broken, agyError: 'AGY_ERROR {}' }), 'agent_error');
});

test('a denial wins over a schema failure', () => {
  assert.equal(classOf({ denials: [DENIAL], structuredOutput: null }), 'soft_denied');
  assert.equal(classOf({ denials: [DENIAL] }), 'soft_denied');
});

test('missing or invalid structured output ends schema_invalid', () => {
  assert.equal(classOf({ structuredOutput: null }), 'schema_invalid');
  const invalid = classify(facts({ structuredOutput: { ...REVIEW, verdict: 'maybe' } }), { schema: SCHEMA });
  assert.equal(invalid.failureClass, 'schema_invalid');
  assert.equal(invalid.schemaErrors[0].path, '/verdict');
});

test('every combination of facts maps to exactly one state and class', () => {
  const exits = [{ code: 0, signal: null }, { code: 1, signal: null }, { code: 2, signal: null }, { code: 3, signal: null }, { code: null, signal: 'SIGINT' }];
  const statuses = ['success', 'error', 'cancelled', 'waiting', 'other', null];
  const reasons = [null, 'interrupted', 'print_timeout', 'error', 'unknown'];
  forAll(500, 11, (random) => {
    const pick = (values) => values[Math.floor(random() * values.length)];
    const run = facts({
      exit: pick(exits),
      resultStatus: pick(statuses),
      finishedReason: pick(reasons),
      denials: random() < 0.5 ? [] : [DENIAL],
      structuredOutput: pick([REVIEW, null, { verdict: 'approve' }]),
    });
    const outcome = classify(run, { schema: SCHEMA });
    const completed = run.exit.code === 0 && !run.exit.signal && run.resultStatus === 'success' && run.finishedReason === null && run.denials.length === 0 && run.structuredOutput === REVIEW;
    assert.equal(outcome.state, completed ? 'completed' : 'failed');
    assert.equal(outcome.failureClass === null, completed);
  });
});
