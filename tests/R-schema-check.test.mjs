// SPDX-License-Identifier: Apache-2.0
/** @file Checks the schema validator against the review output schema and its supported keywords. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { validate } from '../plugins/agy/scripts/lib/schema-check.mjs';
import { FIXTURES, PLUGIN_ROOT } from './helpers.mjs';
import { forAll } from './generators.mjs';

const SCHEMA = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'schemas', 'review-output.schema.json'), 'utf8'));
const SP07 = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'review-schema-sp07.json'), 'utf8')).stream.at(-1).result.structured_output;

const paths = (value) => validate(SCHEMA, value).map((error) => error.path);

test('the SP-07 structured output satisfies the review schema', () => {
  assert.deepEqual(validate(SCHEMA, SP07), []);
});

test('each schema keyword reports its violation at the JSON Pointer of the value', () => {
  const finding = SP07.findings[0];
  assert.deepEqual(paths({ ...SP07, verdict: 'ship-it' }), ['/verdict']);
  assert.deepEqual(paths({ ...SP07, summary: '' }), ['/summary']);
  assert.deepEqual(paths({ ...SP07, extra: 1 }), ['/extra']);
  assert.deepEqual(paths({ verdict: 'approve', summary: 'x', findings: [] }), ['/next_steps']);
  assert.deepEqual(paths({ ...SP07, findings: [{ ...finding, line_start: 0 }] }), ['/findings/0/line_start']);
  assert.deepEqual(paths({ ...SP07, findings: [{ ...finding, line_start: 1.5 }] }), ['/findings/0/line_start']);
  assert.deepEqual(paths({ ...SP07, findings: [{ ...finding, confidence: 2 }] }), ['/findings/0/confidence']);
  assert.deepEqual(paths({ ...SP07, next_steps: [''] }), ['/next_steps/0']);
  assert.deepEqual(paths('not an object'), ['']);
});

test('an unsupported keyword fails the check instead of passing silently', () => {
  assert.deepEqual(validate({ type: 'string', pattern: '^a' }, 'a').map((error) => error.message), [
    'The schema keyword pattern is not supported.',
  ]);
});

test('minLength counts code points, so one emoji is one character', () => {
  assert.deepEqual(validate({ type: 'string', minLength: 2 }, '\u{1F600}'), [{ path: '', message: 'Expected at least 2 characters.' }]);
});

test('removing any required review field always yields an error at that field', () => {
  const required = SCHEMA.required;
  forAll(200, 5, (random) => {
    const field = required[Math.floor(random() * required.length)];
    const { [field]: _removed, ...rest } = SP07;
    assert.ok(paths(rest).includes(`/${field}`));
  });
});
