// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the latency budgets and the stress tests run in their own serial step after the parallel suite. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from './helpers.mjs';

const TESTS = join(REPO_ROOT, 'tests');
const GUARD = '--import ./tests/agy-guard.mjs';
// WHY: these tests measure the latency budgets of the design benchmarks, whose bounds hold only without the load of the parallel suite.
const BUDGET_TESTS = Object.freeze(['SessionEnd budget:', 'Status timing:', 'Status timing (ticket part):', 'IT6 Disabled path:', 'IT6 Gate in another workspace:']);

/**
 * Reads the text of every file under the tests folder whose name ends with a suffix.
 *
 * @param {string} suffix - The file name suffix, such as `.test.mjs`.
 * @returns {string[]} The texts.
 */
const textsOf = (suffix) =>
  readdirSync(TESTS, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(suffix))
    .map((name) => readFileSync(join(TESTS, name), 'utf8'));

const declares = (texts, name) => texts.some((text) => text.includes(`test('${name}`));

test('T1-test-quality#8: npm test runs the parallel suite first and then every budget file one at a time', () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const steps = scripts.test.split(' && ');
  assert.equal(steps.length, 2, scripts.test);
  assert.equal(steps[0], `node --test ${GUARD} "tests/**/*.test.mjs"`);
  assert.equal(steps[1], `node --test ${GUARD} --test-concurrency=1 "tests/**/*.budget.mjs" "tests/**/*.serial.mjs"`);
});

test('T1-test-quality#8: each latency budget test lives in a budget file and in no file of the parallel suite', () => {
  const parallel = textsOf('.test.mjs');
  const serial = textsOf('.budget.mjs');
  for (const name of BUDGET_TESTS) {
    assert.ok(declares(serial, name), `a budget file declares ${name}`);
    assert.ok(!declares(parallel, name), `no parallel test file declares ${name}`);
  }
});

// WHY: the stress tests check record and link integrity among their own concurrent writers; the load of the parallel suite pushes the hook deadlines past their bounds.
test('the stress tests live in a serial file and in no file of the parallel suite', () => {
  const parallel = textsOf('.test.mjs');
  const serial = textsOf('.serial.mjs');
  for (const name of ['Stress test: ten writers', 'Stress test: the fault-injection variant', 'Stress test: rescue launches']) {
    assert.ok(declares(serial, name), `a serial file declares ${name}`);
    assert.ok(!declares(parallel, name), `no parallel test file declares ${name}`);
  }
});
