// SPDX-License-Identifier: Apache-2.0
/**
 * @file Provides the supervision runtime of the package B tests and the census that ends each of them with 0 leaked processes.
 *
 * Other B test files import the helpers. Run directly, the file checks that the census finds a
 * started process by its command line and that the cleanup ends it.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseNdjson } from './helpers.mjs';
import { jobDirs, killAll, leakedProcesses, makeRuntime, readJson, runCompanion, settleLeaks, waitFor } from './runtime-fixture.mjs';

/** The session id of every B launch. */
export const SESSION = '11111111-1111-4111-8111-111111111111';

/** Whether the platform has POSIX process groups and signals. */
export const POSIX = process.platform !== 'win32';

// WHY: the B test files import the census through this module, which keeps their helpers in one place.
export { killAll, leakedProcesses, settleLeaks };

/**
 * Creates a fixture runtime for a B test, which ends with the census of the fixture runtime.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {object} options - The runtime options.
 * @param {string} [options.fixture] - The fixture as `<version>/<name>`.
 * @param {string | null} [options.mode] - The fake mode; `B-script` by default.
 * @param {Record<string, number>} [options.shorter] - Shorter bounds by field path.
 * @param {Record<string, string>} [options.extra] - Further environment variables.
 * @returns {ReturnType<typeof makeRuntime>} The runtime; push pids that the test starts itself to `extraPids`.
 */
export const bRuntime = (t, { fixture, mode = 'B-script', shorter = {}, extra = {} } = {}) => {
  const env = { ...(mode ? { FAKE_AGY_MODE: mode } : {}), AGYCC_SHORT_BOUNDS: JSON.stringify(shorter), ...extra };
  return makeRuntime(t, { fixture, extra: env });
};

/**
 * Puts the environment of a runtime into the test process for the launches that the test starts directly, and restores it after the test.
 *
 * A direct `launch()` spawns its worker with the environment of the test process, so without this
 * step the worker would read the HOME of the test process instead of the runtime HOME.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {Record<string, string>} env - The variables to set.
 */
export const useEnv = (t, env) => {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
};

/**
 * Launches a review in the background and returns its job id and folder.
 *
 * @param {object} runtime - The test runtime.
 * @param {object} [options] - Spawn options, such as another cwd.
 * @returns {{jobId: string, dir: string}} The job.
 */
export const launchReview = (runtime, options = {}) => {
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--background', '--json'], options);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const jobId = JSON.parse(run.stdout).job.id;
  const dir = jobDirs(runtime.stateRoot).find((candidate) => candidate.endsWith(jobId));
  return { jobId, dir };
};

/**
 * Waits for the terminal state of a job and returns its result record.
 *
 * @param {string} dir - The job folder.
 * @param {number} [boundMs] - The bound.
 * @returns {Promise<object>} The result record.
 */
export const terminalResult = async (dir, boundMs = 30_000) => {
  const terminal = await waitFor(() => ['completed', 'degraded', 'partial', 'failed', 'cancelled'].includes(readJson(join(dir, 'state.json'))?.state), boundMs);
  assert.ok(terminal, `the job reached no terminal state: ${JSON.stringify(readJson(join(dir, 'state.json')))}`);
  return readJson(join(dir, 'result.json'));
};

/**
 * Reads the descendant ledger of a job.
 *
 * @param {string} dir - The job folder.
 * @returns {object[]} The ledger entries.
 */
export const ledgerOf = (dir) => (existsSync(join(dir, 'descendants.ndjson')) ? parseNdjson(readFileSync(join(dir, 'descendants.ndjson'), 'utf8')) : []);

/**
 * Reads the call records of the fake agy.
 *
 * @param {object} runtime - The test runtime.
 * @returns {object[]} The calls.
 */
export const callsOf = (runtime) => (existsSync(join(runtime.record, 'calls.ndjson')) ? parseNdjson(readFileSync(join(runtime.record, 'calls.ndjson'), 'utf8')) : []);

/**
 * Lists the job folders of a runtime, oldest first by creation time.
 *
 * @param {object} runtime - The test runtime.
 * @returns {string[]} The job folders.
 */
export const jobsOldestFirst = (runtime) =>
  jobDirs(runtime.stateRoot).toSorted((left, right) => readJson(join(left, 'request.json')).createdAt.localeCompare(readJson(join(right, 'request.json')).createdAt));

/**
 * Lists the file names of a folder, or none when it is missing.
 *
 * @param {string} dir - The folder.
 * @returns {string[]} The names.
 */
export const namesIn = (dir) => (existsSync(dir) ? readdirSync(dir) : []);

const runDirectly = process.argv[1] === fileURLToPath(import.meta.url);

if (runDirectly) {
  test('IT3 check Hermetic run: the census finds a started process by its runtime folder and the cleanup ends it', { skip: !POSIX }, async (t) => {
    const runtime = bRuntime(t);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', runtime.base], { stdio: 'ignore', detached: true });
    child.unref();
    assert.ok(await waitFor(() => leakedProcesses(runtime).some((found) => found.pid === child.pid), 3000), 'the census finds the child');
    killAll(leakedProcesses(runtime));
    assert.deepEqual(await settleLeaks(runtime), [], 'no process of the runtime is left');
  });
}
