// SPDX-License-Identifier: Apache-2.0
/** @file Provides temporary folders, process runs and the fake-agy environment for the test suite. */

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/** The repository root. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The plugin folder. */
export const PLUGIN_ROOT = join(REPO_ROOT, 'plugins', 'agy');

/** The fake agy script. */
export const FAKE_AGY = join(REPO_ROOT, 'tests', 'fake-agy', 'agy.mjs');

/** The fixture folder of the fake agy. */
export const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'agy');

/**
 * Creates a temporary folder that the test context removes after the test.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {string} [prefix] - The folder name prefix.
 * @returns {string} The real path of the folder.
 */
export const makeTempDir = (t, prefix = 'agy-test-') => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  // WHY: a detached program can still write its last records while the test ends. The own retries of Node.js 22 do not remove what came in the meantime, so the removal begins anew.
  const isGone = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (error.code !== 'ENOTEMPTY') throw error;
      return false;
    }
  };
  t.after(async () => {
    if (!(await waitFor(isGone))) throw new Error('A program still writes in the temporary folder of the test.');
  });
  return dir;
};

/**
 * Waits until something holds.
 *
 * @template T
 * @param {() => T | Promise<T>} look - Gives a value that counts as soon as it is there.
 * @param {number} [limitMs] - The time limit.
 * @returns {Promise<T>} The last value.
 */
export const waitFor = async (look, limitMs = 15_000) => {
  const end = Date.now() + limitMs;
  while (!(await look()) && Date.now() < end) await sleep(20);
  return look();
};

/**
 * Tells whether a process is alive.
 *
 * @param {number} pid - The process id.
 * @returns {boolean} True when the process exists.
 */
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * Returns the environment that selects the fake agy and one of its fixtures.
 *
 * @param {object} options - The fake-agy options.
 * @param {string} [options.fixture] - The fixture as `<version>/<name>`.
 * @param {string} [options.version] - The version that `--version` prints.
 * @param {string} [options.record] - The folder for call records.
 * @param {Record<string, string>} [options.extra] - Further variables.
 * @returns {Record<string, string>} The environment, based on the current one.
 */
export const fakeAgyEnv = ({ fixture, version, record, extra = {} } = {}) => ({
  ...process.env,
  ...(fixture ? { FAKE_AGY_FIXTURE: fixture } : {}),
  ...(version ? { FAKE_AGY_VERSION: version } : {}),
  ...(record ? { FAKE_AGY_RECORD: record } : {}),
  ...extra,
});

const QUOTE_INSIDE = String.raw`'\''`;
const quoted = (text) => `'${text.replaceAll("'", QUOTE_INSIDE)}'`;

/**
 * Writes an executable `agy` that runs a Node.js script in its place.
 *
 * WHY: agy gets no variable of the surrounding shell but a few named ones, so the program itself carries what a test tells it.
 *
 * @param {string} binDir - The folder that receives the program.
 * @param {{vars?: Record<string, string>, script?: string}} [options] - The variables that the script gets, and the script; the fake by default.
 * @returns {string} The path of the program.
 */
export const installFakeAgy = (binDir, { vars = {}, script = FAKE_AGY } = {}) => {
  const path = join(binDir, 'agy');
  const set = Object.entries(vars).map(([name, value]) => `export ${name}=${quoted(value)}\n`).join('');
  writeFileSync(path, `#!/bin/sh\n${set}exec ${quoted(process.execPath)} ${quoted(script)} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
};

/**
 * Runs a Node.js script to completion.
 *
 * @param {string} script - The script path.
 * @param {string[]} args - The script arguments.
 * @param {object} [options] - Spawn options such as cwd, env and input.
 * @returns {{status: number | null, stdout: string, stderr: string}} The run result.
 */
export const runNode = (script, args, options = {}) => {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 60_000, ...options });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

/**
 * Starts a Node.js script without waiting for it.
 *
 * @param {string} script - The script path.
 * @param {string[]} args - The script arguments.
 * @param {object} [options] - Spawn options such as cwd and env.
 * @returns {import('node:child_process').ChildProcess} The child process.
 */
export const startNode = (script, args, options = {}) => spawn(process.execPath, [script, ...args], options);

/**
 * Parses NDJSON text into objects, skipping blank lines.
 *
 * @param {string} text - The NDJSON text.
 * @returns {object[]} The parsed lines.
 */
export const parseNdjson = (text) =>
  text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
