// SPDX-License-Identifier: Apache-2.0
/** @file Runs the stand-in agy through the module that alone may start it, with short bounds, and counts from outside what was started and what text arrived. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { layOut, runAgent } from '../plugins/agy/scripts/lib/agent-run.mjs';
import { openHome } from '../plugins/agy/scripts/lib/agy-home.mjs';
import { binaryIdentity } from '../plugins/agy/scripts/lib/agy-install.mjs';
import { spawnDetached } from '../plugins/agy/scripts/lib/process.mjs';
import { TOOLS, agentOf } from '../plugins/agy/scripts/lib/run-rules.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
import { neutralEnv } from './env.mjs';
import { alive, installFakeAgy, makeTempDir, parseNdjson, waitFor } from './helpers.mjs';

/** Bounds that let every rule of the supervision come into play within a few seconds. */
export const FAST = Object.freeze({
  cancelWatchMs: 100, 'census.otherMs': 1000, 'census.commandWorkMs': 400, 'census.survivorRecheckMs': 300,
  interruptGraceMs: 1000, terminateGraceMs: 800, descendantGraceMs: 800, containmentWaitMs: 1500, pipeDrainMs: 1000,
});

/**
 * The condition of a test that needs a list of all programs.
 *
 * WHY: some hosts give none, and then nobody can tell which programs a run started and whether they
 * have ended. The checks of the project run where there is one.
 */
export const NEEDS_LIST = Object.freeze({ skip: process.env.CI === undefined && spawnSync('/bin/ps', ['-A']).status !== 0 && 'this host gives no list of programs' });

/** An isolation that isolates nothing, so that the stand-in runs on every host. */
export const OPEN = Object.freeze({ ok: true, provider: 'none', limits: [], setup: spawnDetached, run: spawnDetached });

/**
 * Writes a stand-in that answers both questions like agy and then does what a test says. It notes each of its starts, so `seenBy` counts them.
 *
 * @param {string} rest - The code of the run. `first()` prints the first message as agy does, `emit(event)` any other one.
 * @param {string} [always] - Code that runs at every start.
 * @returns {string} The script.
 */
export const answering = (rest, always = '') => String.raw`import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
mkdirSync(process.env.FAKE_AGY_RECORD, { recursive: true });
appendFileSync(process.env.FAKE_AGY_RECORD + '/starts.ndjson', JSON.stringify({ argv, pid: process.pid }) + '\n');
const after = (flag) => argv[argv.indexOf(flag) + 1];
const emit = (event) => console.log(JSON.stringify(event));
const first = () => emit({ event: 'init', conversation_id: 'c', init: { cwd: process.cwd(), agent: after('--agent'), permission_mode: 'request-review' } });
${always}
if (argv.includes('--version')) console.log('1.6.4');
else if (argv.includes('/permissions')) emit({ status: 'SUCCESS', num_turns: 0, conversation_id: '', command: { data: { permissions: [{ scope: 'global', deny: JSON.parse(readFileSync(after('--settings'), 'utf8')).permissions.deny }] } } });
else { ${rest} }
`;

/** A program as the installation would have found it. */
export const programAt = (path) => ({ path, identity: binaryIdentity(path) });

const linesIn = (runtime, name) => {
  const path = join(runtime.record, `${name}.ndjson`);
  return existsSync(path) ? parseNdjson(readFileSync(path, 'utf8')) : [];
};

/**
 * Counts what the stand-in itself noted.
 *
 * @param {object} runtime - The place of the test.
 * @returns {{probes: number, lists: number, runs: number, texts: string[], signals: object[], calls: object[]}} The questions for the version, those for the rules, the runs, the texts that arrived whole, the signals, and all calls.
 */
export const seenBy = (runtime) => {
  const calls = linesIn(runtime, 'calls');
  const starts = linesIn(runtime, 'starts');
  const isProbe = ({ argv }) => argv.includes('--version');
  const isList = ({ argv }) => argv.includes('/permissions');
  return {
    probes: starts.filter(isProbe).length,
    lists: starts.filter(isList).length,
    runs: starts.filter((start) => !isProbe(start) && !isList(start)).length,
    texts: calls.filter(({ kind }) => kind === 'stream').map(({ stdin }) => stdin).filter((stdin) => stdin !== '').map((stdin) => JSON.parse(stdin).message.content),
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
 * Signs in to the folder that an installation keeps for agy, with a synthetic file.
 *
 * @param {string} data - The data folder.
 * @returns {string} The file.
 */
export const signInAt = (data) => {
  const folder = join(data, 'agy', 'sign-in', 'antigravity-cli');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, 'antigravity-oauth-token-unified');
  writeFileSync(path, 'synthetic sign-in\n', { mode: 0o600 });
  return path;
};

/**
 * Prepares a place in which the stand-in runs. At the end of the test no program of it may be left.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {{fixture?: string, mode?: string, extra?: Record<string, string>, script?: string, source?: string, mayLeave?: boolean}} [options] - The recording, the way of the stand-in, further variables for it, the text of another script in its place, or the path of another program, and whether programs may be left, which are then ended.
 * @returns {object} The place, with the program, the data folder and the folder of the run.
 */
export const placeOf = (t, { fixture = '1.5.20/R-response-only-sp07', mode, extra = {}, script, source, mayLeave = false } = {}) => {
  const held = {};
  t.after(async () => {
    const left = await leftIn(held.place);
    for (const pid of left) process.kill(pid, 'SIGKILL');
    if (!mayLeave) assert.deepEqual(left, [], 'a program of the run is left');
  });
  const base = makeTempDir(t);
  const [home, record, bin, data] = ['home', 'record', 'bin', 'data'].map((name) => join(base, name));
  for (const path of [home, bin, data]) mkdirSync(path, { mode: 0o700 });
  const token = signInAt(data);
  const vars = { FAKE_AGY_FIXTURE: fixture, FAKE_AGY_RECORD: record, ...(mode ? { FAKE_AGY_MODE: mode } : {}), ...extra };
  if (script !== undefined) writeFileSync(join(base, 'script.mjs'), script);
  const program = installFakeAgy(bin, { vars, ...(script === undefined ? {} : { script: join(base, 'script.mjs') }) });
  if (source !== undefined) writeFileSync(program, readFileSync(source));
  held.place = { base, home, record, data, token, program, folder: join(base, 'run'), env: neutralEnv({ HOME: home }) };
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
 * @param {readonly string[]} [options.tools] - The tools that the run may use.
 * @param {object} [options.port] - Parts of the port.
 * @returns {Promise<{report: object, told: string[], folders: object, home: object}>} What became of the run, what the port was told in its order, and the folders.
 */
export const runHere = async (place, { text = 'Say hello.', shorter = {}, program = programAt(place.program), tools = TOOLS, port = {} } = {}) => {
  const told = [];
  mkdirSync(place.folder, { mode: 0o700 });
  const folders = layOut(place.folder);
  const agent = agentOf({ conversation: 1, files: folders.files, hasProject: false, hasContext: false });
  const { home } = openHome({ folder: join(place.data, 'state') }, 'conversation', agent);
  const limits = bounds('task', 'task-read-only', { platform: process.platform, shorter: { ...FAST, ...shorter } });
  const report = await runAgent({ program, text, folders, home, agent: agent.name, tools, limits }, {
    isolation: OPEN,
    env: place.env,
    ask: () => 'go',
    ...port,
    whenSpawned: (run) => { told.push(`spawned ${run.version}`); return port.whenSpawned?.(run) ?? true; },
    whenReceived: () => told.push('received'),
  });
  return { report, told, folders, home };
};
