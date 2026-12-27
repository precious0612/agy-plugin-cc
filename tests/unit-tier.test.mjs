// SPDX-License-Identifier: Apache-2.0
/** @file Checks which test files each run of the suite takes, and that a file which starts a program never slips into the unit tier. */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import * as helpers from './helpers.mjs';
import { starterOf, unitFiles } from './unit-tier.mjs';

const { REPO_ROOT, makeTempDir } = helpers;
const TESTS = join(REPO_ROOT, 'tests');
const HARMLESS = ['REPO_ROOT', 'PLUGIN_ROOT', 'FIXTURES', 'makeTempDir', 'parseNdjson', 'waitFor', 'alive'];

/**
 * Classifies the first of some synthetic modules.
 *
 * @param {Record<string, string>} modules - The module texts by their path below the tests folder; the first one is the test file.
 * @returns {string | null} The disqualifying import, or null.
 */
const classify = (modules) => {
  const byPath = new Map(Object.entries(modules).map(([name, text]) => [join(TESTS, name), text]));
  return starterOf([...byPath.keys()][0], (path) => byPath.get(path) ?? assert.fail(`unexpected read of ${path}`));
};

test('Unit tier: a file that starts nothing belongs to it, also with harmless helpers, plugin modules and an import cycle', () => {
  assert.equal(classify({ 'a.test.mjs': "import { test } from 'node:test';\nimport { makeTempDir, parseNdjson as lines } from './helpers.mjs';\nimport { start } from '../plugins/agy/scripts/lib/backend-print.mjs';\n" }), null);
  assert.equal(classify({ 'a.test.mjs': "import { b } from './fixtures/b.mjs';\n", 'fixtures/b.mjs': "import { a } from '../a.test.mjs';\n" }), null);
});

test('Unit tier: every way to import a starter keeps a file out', () => {
  const cases = [
    ["import { spawn } from 'node:child_process';", 'node:child_process'],
    ["import { spawn } from 'child_process';", 'child_process'],
    ["import {\n  createServer,\n} from \"node:net\";", 'node:net'],
    ["import 'node:http';", 'node:http'],
    ["const { Worker } = await import('node:worker_threads');", 'node:worker_threads'],
    ["export { spawn } from 'node:child_process';", 'node:child_process'],
    ["await import('node:tls', { with: {} });", 'node:tls'],
    ['await import(`node:net`);', 'node:net'],
    ["createRequire(import.meta.url)('x'); require('node:https');", 'node:https'],
    ["import {\n  makeTempDir, // the caller's folder\n  runNode as run,\n} from './helpers.mjs';", 'runNode'],
    ["import * as helpers from './helpers.mjs';\nhelpers.startNode('x');", 'startNode'],
    ["const word = 'import';\nimport { spawn } from 'node:child_process';", 'node:child_process'],
    ["// the rows come from '\nimport { connect } from 'node:net';", 'node:net'],
  ];
  for (const [text, starter] of cases) assert.equal(classify({ 'a.test.mjs': `// a comment\n${text}\n` }), starter, text);
  assert.equal(classify({ 'a.test.mjs': "import './b.mjs';\n", 'b.mjs': "import './deep/c.mjs';\n", 'deep/c.mjs': "import { fork } from 'node:child_process';\n" }), 'node:child_process');
});

test('Unit tier: every helper that is not listed as harmless keeps a file out, also one that is added later', () => {
  for (const name of Object.keys(helpers)) assert.equal(classify({ 'a.test.mjs': `import { ${name} } from './helpers.mjs';\n` }), HARMLESS.includes(name) ? null : name);
});

test('Unit tier: a module that exists only in a string of a test does not stop the search', (t) => {
  const file = join(makeTempDir(t), 'a.test.mjs');
  writeFileSync(file, `const code = "import './gone.mjs'; import '${join(TESTS, 'gone.mjs')}';";\n`);
  assert.equal(starterOf(file), null);
  assert.equal(starterOf(join(TESTS, 'gone.test.mjs')), null);
});

test('Unit tier: npm run test:unit runs it, and the list holds pure tests and no runtime test', () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(scripts['test:unit'], 'node tests/unit-tier.mjs');
  const names = unitFiles().map((file) => basename(file));
  for (const name of ['env.test.mjs', 'mcp.test.mjs', 'B-supervision.test.mjs']) assert.ok(names.includes(name), name);
  for (const name of ['agent-run.test.mjs', 'start.test.mjs', 'executor.test.mjs']) assert.ok(!names.includes(name), name);
});

test('npm test runs the parallel suite first and then the serial files one at a time', () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const guard = 'node --test --import ./tests/agy-guard.mjs';
  assert.equal(scripts.test, `${guard} "tests/**/*.test.mjs" && ${guard} --test-concurrency=1 "tests/**/*.serial.mjs"`);
});
