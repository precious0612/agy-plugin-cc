// SPDX-License-Identifier: Apache-2.0
/** @file Checks the review result: the output source, the schema check, the finding order, the location notices and the schema echo. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildReviewResult, orderFindings } from '../plugins/agy/scripts/lib/review-result.mjs';
import { validate } from '../plugins/agy/scripts/lib/schema-check.mjs';
import { FIXTURES, PLUGIN_ROOT } from './helpers.mjs';
import { forAll } from './generators.mjs';

const SCHEMA = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'schemas', 'review-output.schema.json'), 'utf8'));
const SP07 = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'review-schema-sp07.json'), 'utf8')).stream.at(-1).result.structured_output;

const facts = (overrides) => ({ structuredOutput: null, response: null, responseText: null, schemaEcho: null, ...overrides });

test('structured output wins, and a valid JSON response is the second source', () => {
  const structured = buildReviewResult(facts({ structuredOutput: SP07, response: 'ignored' }), SCHEMA, null);
  assert.deepEqual([structured.source, structured.valid, structured.verdict], ['structured_output', true, 'needs-attention']);
  const fromResponse = buildReviewResult(facts({ response: JSON.stringify(SP07) }), SCHEMA, null, { variant: 'adversarial-review', targetLabel: 'working tree diff' });
  assert.deepEqual([fromResponse.source, fromResponse.valid, fromResponse.variant, fromResponse.targetLabel], ['response', true, 'adversarial-review', 'working tree diff']);
  const fenced = buildReviewResult(facts({ response: `\`\`\`json\n${JSON.stringify(SP07)}\n\`\`\`` }), SCHEMA, null);
  assert.equal(fenced.valid, true);
});

test('IT2 check Schema check: an invalid value keeps the raw response and its first errors with JSON pointers', () => {
  const invalid = buildReviewResult(facts({ structuredOutput: { ...SP07, verdict: 'ship-it' }, response: 'raw text' }), SCHEMA, null);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.schemaErrors[0].path, '/verdict');
  assert.equal(invalid.rawResponse, 'raw text');
  const none = buildReviewResult(facts({ response: 'The change looks fine.' }), SCHEMA, null);
  assert.deepEqual([none.source, none.valid, none.payload], [null, false, null]);
  assert.equal(none.rawResponse, 'The change looks fine.');
  const flood = buildReviewResult(facts({ structuredOutput: { ...SP07, next_steps: Array.from({ length: 50 }, () => '') } }), SCHEMA, null);
  assert.equal(flood.schemaErrors.length, 20, 'the result keeps the first errors only');
});

test('every keyword of the shipped schema is one the validator supports, and the shipped schema passes itself', () => {
  const keywords = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return undefined;
    Object.keys(node).forEach((key) => keywords.add(key));
    ['properties', 'items', 'additionalProperties'].forEach((key) => {
      const child = node[key];
      if (key === 'properties' && child) Object.values(child).forEach(walk);
      else if (child && typeof child === 'object') walk(child);
    });
    return undefined;
  };
  walk(SCHEMA);
  const supported = new Set(['$schema', '$comment', 'type', 'required', 'properties', 'additionalProperties', 'items', 'enum', 'minLength', 'minimum', 'maximum']);
  assert.deepEqual([...keywords].filter((key) => !supported.has(key)), []);
  assert.deepEqual(validate(SCHEMA, SP07), []);
});

test('findings run from critical to low and keep their order within one severity', () => {
  const findings = ['low', 'critical', 'medium', 'critical', 'other', 'high'].map((severity, at) => ({ severity, title: `${severity}-${at}` }));
  assert.deepEqual(orderFindings(findings).map((finding) => finding.title), ['critical-1', 'critical-3', 'high-5', 'medium-2', 'low-0', 'other-4']);
  forAll(200, 17, (random) => {
    const pool = ['critical', 'high', 'medium', 'low'];
    const shuffled = Array.from({ length: 8 }, (_, at) => ({ severity: pool[Math.floor(random() * 4)], at }));
    const ranks = orderFindings(shuffled).map((finding) => pool.indexOf(finding.severity));
    assert.deepEqual(ranks, [...ranks].sort((left, right) => left - right));
  });
});

test('a finding outside the repository and the diff, or with line_end below line_start, gets a location notice', () => {
  const value = {
    ...SP07,
    findings: [
      { ...SP07.findings[0], file: './src/calc.js' },
      { ...SP07.findings[1], file: 'nowhere.js' },
      { ...SP07.findings[1], file: 'src/calc.js', line_start: 9, line_end: 3 },
    ],
  };
  const result = buildReviewResult(facts({ structuredOutput: value }), SCHEMA, { knownPaths: ['src/calc.js'] });
  assert.deepEqual(result.locationNotices, [{ finding: 1, reason: 'unknown_path' }, { finding: 2, reason: 'line_order' }]);
  assert.equal(result.findings[1].file, 'nowhere.js', 'file values stay verbatim');
});

test('a schema echo that differs from the sent schema is recorded, a key reorder is not', () => {
  const reordered = Object.fromEntries(Object.entries(SCHEMA).reverse());
  assert.equal(buildReviewResult(facts({ structuredOutput: SP07, schemaEcho: reordered }), SCHEMA, null).schemaEchoDiffers, false);
  assert.equal(buildReviewResult(facts({ structuredOutput: SP07, schemaEcho: { ...SCHEMA, required: [] } }), SCHEMA, null).schemaEchoDiffers, true);
});
