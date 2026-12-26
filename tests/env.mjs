// SPDX-License-Identifier: Apache-2.0
/** @file Decides which variables of the surrounding shell reach a test, so the host that runs the suite cannot change a result. */

import process from 'node:process';

const SYSTEM_NAMES = ['PATH', 'TMPDIR', 'LANG', 'CI'];
// WHY: Windows starts no program and finds no temporary folder without these.
const WINDOWS_NAMES = ['COMSPEC', 'PATHEXT', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'WINDIR'];
// WHY: the test runner of Node.js hands these to the process of each test file; without them the file reports as a run of its own, and coverage and watch mode lose it.
const RUNNER_NAMES = ['NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'NODE_V8_COVERAGE', 'WATCH_REPORT_DEPENDENCIES'];
const NEUTRAL_NAMES = new Set([...SYSTEM_NAMES, ...WINDOWS_NAMES, ...RUNNER_NAMES]);

// WHY: without HOME a program falls back to the home folder of the account, and without AGYCC_AGY_PATH the plugin searches for an installed agy.
const REQUIRED_NAMES = ['HOME', 'AGYCC_AGY_PATH'];

/**
 * Tells whether a variable of the surrounding shell may reach a test.
 *
 * The comparison ignores case, because Windows spells one variable in several ways, such as `Path` and `PATH`.
 *
 * @param {string} name - The variable name.
 * @returns {boolean} True for the few system and test-runner variables that a test needs.
 */
export const isNeutral = (name) => NEUTRAL_NAMES.has(name.toUpperCase());

/**
 * Builds the environment of a program that a test starts: the neutral variables of the source and the variables that the test names.
 *
 * Every other variable, such as a plugin host, a sandbox mark, a proxy or a credential, stays out.
 *
 * @param {Record<string, string>} extra - The variables of the test; `HOME` and `AGYCC_AGY_PATH` are required.
 * @param {Record<string, string | undefined>} [source] - The surrounding environment; the one of this process by default.
 * @returns {Record<string, string>} A new environment.
 * @throws {TypeError} When a required variable is missing, because the program could then reach the real agy or its configuration.
 */
export const neutralEnv = (extra, source = process.env) => {
  const missing = REQUIRED_NAMES.filter((name) => typeof extra[name] !== 'string');
  if (missing.length > 0) throw new TypeError(`neutralEnv needs ${missing.join(' and ')} from the test.`);
  return { ...Object.fromEntries(Object.entries(source).filter(([name]) => isNeutral(name))), ...extra };
};
