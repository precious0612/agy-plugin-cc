// SPDX-License-Identifier: Apache-2.0
/** @file Checks the import rule of the functional core: core modules import only core modules and touch no effectful global. Checks also which modules write and delete files. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const LIB = join(PLUGIN_ROOT, 'scripts', 'lib');
// WHY: the two pure boundary modules join the core in the scan, so the codec and the environment policy stay free of effects.
const PURE_MODULES = [
  'outcome',
  'schema-check',
  'agy-events',
  'agy-env',
  'agy-tools',
  'run-rules',
  'confine-rules',
  'supervision',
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
  'task-places',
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
  'diagnosis',
  'discovery',
  'notice-channels',
  'notice-text',
  'progress',
  'attempt-rule',
  'task-report',
];
// WHY: a digest, the check of a signature and the arithmetic of a path depend on their input alone; everything else of these modules, such as a random number, stays forbidden.
const PURE_PARTS = {
  canonical: { 'node:crypto': ['createHash'] },
  precondition: { 'node:crypto': ['createPublicKey', 'verify'] },
  'confine-rules': { 'node:path': ['posix'] },
  'run-rules': { 'node:path': ['posix'] },
  'task-places': { 'node:path': ['dirname', 'join'] },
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

// WHY: nothing of a task goes without a release. So whoever can delete stands here with all that it takes away, and nobody joins this list by accident.
const DELETERS = {
  'agent-isolation': 'the decoys of its own self-check',
  'agy-home': 'whatever lies in the place of a file that is written anew for agy',
  'import-changes': 'its own files for an import, and what the import itself removes from the project',
  'private-folder': 'a new file or folder that cannot be finished, and an empty folder',
  'project-changes': 'its own files for a comparison',
  'redact-logs': 'the raw log, once it was read',
  space: 'notes on space that do not hold any more',
  state: 'its own temporary files',
  'state-root': 'its own probe file',
  'task-objects': 'a new object that cannot be finished',
  'view-copy': 'the files that were copied out of the project',
};
// Whoever writes, apart from these.
const WRITERS = ['agent-run', 'changeset-file', 'command-batch', 'confine-check', 'job-supervisor', 'project-check', 'steps-file'];
const DELETES = /^(?:rm|rmdir|unlink)(?:Sync)?$/;
const WRITES = /^(?:write|writev|writeFile|appendFile|mkdir|mkdtemp|rename|copyFile|cp|symlink|link|chmod|fchmod|lchmod|chown|fchown|lchown|truncate|ftruncate|utimes|futimes|lutimes|createWriteStream)(?:Sync)?$/;

test('only the listed modules write files, and only the listed ones delete any', () => {
  const root = join(PLUGIN_ROOT, 'scripts');
  const modules = readdirSync(root, { recursive: true }).map(String).filter((path) => path.endsWith('.mjs'));
  const namesIn = (path) => [...readFileSync(join(root, path), 'utf8').matchAll(/^import ([^'"]*) from 'node:fs(?:\/promises)?';/gm)].flatMap(([, names]) => {
    assert.match(names, /^\{[^}]*\}$/, `${path} takes the file system as a whole`);
    return names.match(/\w+/g);
  });
  const those = (pattern) => modules.filter((path) => namesIn(path).some((name) => pattern.test(name))).map((path) => path.replace(/^lib\/|\.mjs$/g, '')).sort();
  assert.deepEqual(those(DELETES), Object.keys(DELETERS).sort());
  assert.deepEqual(those(WRITES).filter((name) => !Object.hasOwn(DELETERS, name)), WRITERS);
});

test('the literal filter keeps template expressions and drops only literal text', () => {
  assert.equal(withoutStringText("a('process') + b(\"Date\")"), "a('') + b(\"\")");
  assert.match(withoutStringText('`x ${process.pid} y`'), /process\.pid/);
  assert.doesNotMatch(withoutStringText('`handle the process ${n}`'), /process/);
});
