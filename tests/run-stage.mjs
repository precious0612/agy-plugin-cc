// SPDX-License-Identifier: Apache-2.0
/** @file Runs the stand-in agy through the module that alone may start it, with short bounds, and counts from outside what was started and what text arrived. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { binaryIdentity } from '../plugins/agy/scripts/lib/agy-install.mjs';
import { runAgent } from '../plugins/agy/scripts/lib/agent-run.mjs';
import { spawnDetached } from '../plugins/agy/scripts/lib/process.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
import { neutralEnv } from './env.mjs';
import { FAKE_AGY, alive, makeTempDir, parseNdjson, waitFor } from './helpers.mjs';

/** Bounds that let every rule of the supervision come into play within a few seconds. */
export const FAST = Object.freeze({
  cancelWatchMs: 100, 'census.otherMs': 1000, 'census.commandWorkMs': 400, 'census.survivorRecheckMs': 300,
  interruptGraceMs: 1000, terminateGraceMs: 800, descendantGraceMs: 800, containmentWaitMs: 1500, pipeDrainMs: 1000,
});

/** The stand-in agy, as the installation would have found it. */
export const standIn = (path = FAKE_AGY) => ({ path, command: process.execPath, prefix: [path], identity: binaryIdentity(path) });

const linesIn = (runtime, name) => {
  const path = join(runtime.record, `${name}.ndjson`);
  return existsSync(path) ? parseNdjson(readFileSync(path, 'utf8')) : [];
};

/**
 * Counts what the stand-in itself noted.
 *
 * @param {object} runtime - The place of the test.
 * @returns {{probes: number, runs: number, texts: string[], signals: object[], calls: object[]}} The questions for the version, the runs, the texts that arrived whole, the signals, and all calls.
 */
export const seenBy = (runtime) => {
  const calls = linesIn(runtime, 'calls');
  const starts = linesIn(runtime, 'starts');
  const isProbe = ({ argv }) => argv.includes('--version');
  return {
    probes: starts.filter(isProbe).length,
    runs: starts.filter((start) => !isProbe(start)).length,
    texts: calls.filter(({ kind }) => kind === 'stream').map(({ stdin }) => JSON.parse(stdin).message.content),
    signals: calls.filter(({ kind }) => kind === 'signal'),
    calls,
  };
};

/**
 * Finds the programs of the stand-in that still run, by the numbers that it noted itself. So this works without a list of all programs, which some hosts do not give.
 *
 * @param {object} place - The place of the test.
 * @param {number} [graceMs] - How long they may take to end.
 * @returns {Promise<number[]>} Their numbers.
 */
export const leftIn = async (place, graceMs = 3000) => {
  const noted = () => [...linesIn(place, 'starts'), ...linesIn(place, 'calls')].map(({ pid }) => pid).filter((pid) => Number.isInteger(pid) && pid !== process.pid);
  await waitFor(() => !noted().some(alive), graceMs);
  return noted().filter(alive);
};

/**
 * Prepares a place in which the stand-in runs. At the end of the test no program of it may be left.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {{fixture?: string, mode?: string, extra?: Record<string, string>, mayLeave?: boolean}} [options] - The recording, the way of the stand-in, further variables, and whether programs may be left, which are then ended.
 * @returns {object} The place, with the folder of the run.
 */
export const placeOf = (t, { fixture = '1.5.20/R-response-only-sp07', mode, extra = {}, mayLeave = false } = {}) => {
  const held = {};
  t.after(async () => {
    const left = await leftIn(held.place);
    for (const pid of left) process.kill(pid, 'SIGKILL');
    if (!mayLeave) assert.deepEqual(left, [], 'a program of the run is left');
  });
  const base = makeTempDir(t);
  const [home, record, folder] = ['home', 'record', 'run'].map((name) => join(base, name));
  for (const path of [home, folder]) mkdirSync(path, { mode: 0o700 });
  const env = neutralEnv({ HOME: home, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_FIXTURE: fixture, FAKE_AGY_RECORD: record, ...(mode ? { FAKE_AGY_MODE: mode } : {}), ...extra });
  held.place = { base, home, record, folder, env };
  return held.place;
};

/**
 * Runs the stand-in once.
 *
 * @param {object} place - The place.
 * @param {object} [options] - What differs from a plain run.
 * @param {string} [options.text] - The text.
 * @param {Record<string, number>} [options.shorter] - Bounds by their field path.
 * @param {object} [options.program] - The program.
 * @param {object} [options.port] - Parts of the port.
 * @returns {Promise<{report: object, told: string[]}>} What became of the run, and what the port was told in its order.
 */
export const runHere = async (place, { text = 'Say hello.', shorter = {}, program = standIn(), port = {} } = {}) => {
  const told = [];
  const limits = bounds('task', 'task-read-only', { platform: process.platform, shorter: { ...FAST, ...shorter } });
  const report = await runAgent({ program, text, folder: place.folder, limits }, {
    launch: spawnDetached,
    env: place.env,
    ask: () => 'go',
    ...port,
    whenSpawned: (run) => { told.push(`spawned ${run.version}`); return port.whenSpawned?.(run) ?? true; },
    whenReceived: () => told.push('received'),
  });
  return { report, told };
};
