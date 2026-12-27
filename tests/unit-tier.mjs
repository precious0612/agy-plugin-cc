// SPDX-License-Identifier: Apache-2.0
/** @file Runs the unit tier: the test files that take no process or network module on the test side, so they also pass inside a sandbox that denies `ps` and listeners. */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as helpers from './helpers.mjs';

const TESTS = dirname(fileURLToPath(import.meta.url));
const HELPERS = join(TESTS, 'helpers.mjs');
// WHY: helpers.mjs also starts programs, so a unit test may use only these names of it; a name that is added later counts as a starter until it is listed here.
const HARMLESS_HELPERS = new Set(['REPO_ROOT', 'PLUGIN_ROOT', 'FIXTURES', 'makeTempDir', 'parseNdjson', 'waitFor', 'alive']);
const STARTER_HELPERS = Object.keys(helpers).filter((name) => !HARMLESS_HELPERS.has(name));
const STARTER_MODULES = /^(?:node:)?(?:child_process|cluster|dgram|http|http2|https|net|tls|worker_threads)$/;
// WHY: the search needs no parser, because a specifier that only a comment or a string names can keep a file out of the tier but never let one in. The lookahead consumes no quote, so such a match cannot hide the import after it.
const SPECIFIERS = /\b(?:from|import|require)[\s(]*(?=(['"`])([^'"`]+)\1)/g;

const specifiersOf = (text) => Array.from(text.matchAll(SPECIFIERS), (match) => match[2]);

const starterHelperIn = (text) => {
  const words = new Set(text.split(/\W+/));
  return STARTER_HELPERS.find((name) => words.has(name));
};

// WHY: a string of a test can name a module that does not exist; a real import of one fails loudly when the test runs.
const textOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/**
 * Names why a test-side module can start a program or open a listener, following its imports inside the tests folder.
 *
 * The check covers the test side only: a plugin module under test may still run git or a short worker.
 *
 * @param {string} file - The absolute path of the module.
 * @param {(path: string) => string} [read] - Reads a module; the file system by default.
 * @param {ReadonlySet<string>} [seen] - The modules on the way to this one.
 * @returns {string | null} The first import that disqualifies the module, or null for a unit module.
 */
export const starterOf = (file, read = textOf, seen = new Set()) => {
  const below = new Set([...seen, file]);
  const text = read(file);
  for (const from of specifiersOf(text)) {
    if (STARTER_MODULES.test(from)) return from;
    const target = from.startsWith('.') ? resolve(dirname(file), from) : null;
    if (!target?.startsWith(TESTS + sep) || below.has(target)) continue;
    const starter = target === HELPERS ? starterHelperIn(text) : starterOf(target, read, below);
    if (starter) return starter;
  }
  return null;
};

/**
 * Lists the test files of the unit tier.
 *
 * @returns {string[]} The absolute paths, sorted.
 */
export const unitFiles = () =>
  readdirSync(TESTS, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => join(TESTS, name))
    .filter((file) => starterOf(file) === null)
    .sort();

const run = (options) =>
  spawnSync(process.execPath, ['--test', '--import', './tests/agy-guard.mjs', ...options, ...unitFiles()], { cwd: dirname(TESTS), stdio: 'inherit' });

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = run(process.argv.slice(2)).status ?? 1;
