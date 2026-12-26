// SPDX-License-Identifier: Apache-2.0
/** @file Runs the unit tier: the test files that start no program and open no listener, so they also pass inside a sandbox that denies both. */

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const TESTS = dirname(fileURLToPath(import.meta.url));
const HELPERS = join(TESTS, 'helpers.mjs');
// WHY: helpers.mjs also starts programs, so a unit test may take only these names from it; a name that is added later counts as a starter until it is listed here.
const HARMLESS_HELPERS = new Set(['REPO_ROOT', 'PLUGIN_ROOT', 'FIXTURES', 'makeTempDir', 'parseNdjson']);
const STARTER_MODULES = /^(?:node:)?(?:child_process|cluster|dgram|http|http2|https|net|tls|worker_threads)$/;
const IMPORTS = /^\s*(?:import|export)\s+(?:([^'"]*?)\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/gm;

const importsOf = (text) => [...text.matchAll(IMPORTS)].map(([, names = '', fixed, dynamic]) => ({ names, from: fixed ?? dynamic }));

const importedNames = (names) =>
  names
    .replace(/[{}]/g, '')
    .split(',')
    .map((name) => name.trim().split(/\s+as\s+/)[0])
    .filter(Boolean);

/**
 * Names why a test-side module can start a program or open a listener, following its imports inside the tests folder.
 *
 * The check reads imports only: a plugin module that starts a program on its own stays invisible to it.
 *
 * @param {string} file - The absolute path of the module.
 * @param {(path: string) => string} [read] - Reads a module; the file system by default.
 * @param {ReadonlySet<string>} [seen] - The modules on the way to this one.
 * @returns {string | null} The first import that disqualifies the module, or null for a unit module.
 */
export const starterOf = (file, read = (path) => readFileSync(path, 'utf8'), seen = new Set()) => {
  const below = new Set([...seen, file]);
  for (const { names, from } of importsOf(read(file))) {
    if (STARTER_MODULES.test(from)) return from;
    const target = from.startsWith('.') ? resolve(dirname(file), from) : null;
    if (!target?.startsWith(TESTS + sep) || below.has(target)) continue;
    const starter = target === HELPERS ? importedNames(names).find((name) => !HARMLESS_HELPERS.has(name)) : starterOf(target, read, below);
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
