// SPDX-License-Identifier: Apache-2.0
/** @file Checks the import rule of the functional core: core modules import only core modules and touch no effectful global. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const LIB = join(PLUGIN_ROOT, 'scripts', 'lib');
// WHY: the two pure boundary modules join the core in the scan, so the codec and the environment policy stay free of effects.
const PURE_MODULES = [
  'outcome',
  'outcome-review',
  'outcome-seed',
  'outcome-gate',
  'outcome-startup',
  'outcome-supervision',
  'prompts',
  'schema-check',
  'agy-events',
  'agy-env',
  'agy-tools',
  'run-rules',
  'confine-rules',
  'review-target',
  'review-input',
  'review-result',
  'supervision',
  'transcript',
  'handoff',
  'redact',
  'agy-versions',
  'agy-signatures',
  'canonical',
  'refusal',
  'rights',
  'task-identity',
  'request',
  'authorize',
  'submission',
  'grant',
  'precondition',
  'record-chain',
  'instance',
  'release-rule',
  'settlement',
  'task-records',
  'space-rule',
  'record-trust',
  'view-rule',
  'changeset',
  'protected-rule',
  'inventory-rule',
  'judgments',
  'mcp-rule',
  'abilities',
  'discovery',
  'notice-channels',
  'notice-text',
  'attempt-rule',
  'task-report',
];
// WHY: a digest, the check of a signature and the arithmetic of a path depend on their input alone; everything else of these modules, such as a random number, stays forbidden.
const PURE_PARTS = {
  canonical: { 'node:crypto': ['createHash'] },
  precondition: { 'node:crypto': ['createPublicKey', 'verify'] },
  'confine-rules': { 'node:path': ['posix'] },
  'run-rules': { 'node:path': ['posix'] },
};
const FORBIDDEN = [
  ['process', /\bprocess\b/],
  ['Date', /\bDate\b/],
  ['Math.random', /\bMath\.random\b/],
  ['timers', /\b(?:setTimeout|setInterval|setImmediate|clearTimeout|clearInterval|queueMicrotask)\b/],
  ['fetch', /\bfetch\b/],
  ['dynamic import', /\bimport\s*\(/],
  ['require', /\brequire\s*\(/],
];

const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

/**
 * Returns the code with the text of every string and template literal blanked, keeping template expressions.
 *
 * User-facing text may use words such as "process"; only code may not reference the effectful globals.
 *
 * @param {string} code - Source text without comments.
 * @returns {string} The code with literal text removed.
 */
const withoutStringText = (code) => {
  let out = '';
  let quote = null;
  const depth = [];
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (quote === null) {
      if (ch === '}' && depth.length && depth.at(-1) === 0) {
        depth.pop();
        quote = '`';
        out += ch;
        continue;
      }
      if (ch === '{' && depth.length) depth[depth.length - 1] += 1;
      if (ch === '}' && depth.length) depth[depth.length - 1] -= 1;
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (quote === '`' && ch === '$' && code[i + 1] === '{') {
      depth.push(0);
      quote = null;
      out += '${';
      i += 1;
      continue;
    }
    if (ch === quote) {
      quote = null;
      out += ch;
    }
  }
  return out;
};

test('each pure module imports only other pure modules', () => {
  for (const name of PURE_MODULES) {
    const source = readFileSync(join(LIB, `${name}.mjs`), 'utf8');
    const imports = [...source.matchAll(/^\s*import\s([^'"]*)['"]([^'"]+)['"]/gm)];
    for (const [, names, specifier] of imports) {
      const parts = PURE_PARTS[name]?.[specifier];
      if (parts) {
        assert.deepEqual(names.match(/\w+/g).filter((word) => word !== 'from'), parts, `${name}.mjs`);
        continue;
      }
      const target = specifier.match(/^\.\/([a-z-]+)\.mjs$/)?.[1];
      assert.ok(target && PURE_MODULES.includes(target), `${name}.mjs imports ${specifier}`);
    }
  }
});

test('no pure module references process, Date, Math.random, timers, fetch or a dynamic import', () => {
  for (const name of PURE_MODULES) {
    const code = withoutStringText(withoutComments(readFileSync(join(LIB, `${name}.mjs`), 'utf8')));
    for (const [label, pattern] of FORBIDDEN) assert.doesNotMatch(code, pattern, `${name}.mjs references ${label}`);
  }
});

test('the literal filter keeps template expressions and drops only literal text', () => {
  assert.equal(withoutStringText("a('process') + b(\"Date\")"), "a('') + b(\"\")");
  assert.match(withoutStringText('`x ${process.pid} y`'), /process\.pid/);
  assert.doesNotMatch(withoutStringText('`handle the process ${n}`'), /process/);
});
