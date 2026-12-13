// SPDX-License-Identifier: Apache-2.0
/** @file Generates fake SessionStart and SessionEnd inputs, runs the real session hook entry under fake host processes and finds the records that the runs leave. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { SESSION_END_DEADLINE_MS } from '../../../plugins/agy/scripts/lib/session-records.mjs';
import { PLUGIN_ROOT } from '../../helpers.mjs';

/**
 * Lowers the scheduling priority of a load-generating child process, which its own children inherit.
 *
 * The store tests start many processes at once. At the lowest priority they leave the processor to
 * the timing-sensitive tests of other files that the runner starts beside them.
 *
 * @param {import('node:child_process').ChildProcess} child - The child process.
 * @returns {import('node:child_process').ChildProcess} The same child process.
 */
export const lowPriority = (child) => {
  try {
    setPriority(child.pid, constants.priority.PRIORITY_LOW);
  } catch (error) {
    // WHY: a child that already exited has no priority to lower.
    if (error.code !== 'ESRCH') throw error;
  }
  return child;
};

/** The real session hook entry. */
export const SESSION_HOOK = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');

/**
 * Tells whether a SessionEnd run ended within the internal deadline of the entry, so that every step of the entry ran.
 *
 * The entry counts its deadline from the start of its own process, which comes after the spawn. A
 * run whose whole duration, from the spawn to the close, stays below the deadline therefore ran
 * every step. A later run may have skipped any step after the deadline, as the entry must.
 *
 * @param {{durationMs: number}} run - The run, with its duration from the spawn to the close.
 * @returns {boolean} True when the run ended within the deadline.
 */
export const withinEndDeadline = (run) => run.durationMs < SESSION_END_DEADLINE_MS;

/**
 * Tells whether a /clear pair must yield a link: its SessionEnd ran within the deadline and its SessionStart read its input.
 *
 * Each entry skips its half when it misses its bound: the end entry after its 800 ms deadline, and
 * the start entry after its input bound, when it records the source `unread` instead of `clear`.
 * Either gap rightly leaves no link.
 *
 * @param {{durationMs: number}} endRun - The SessionEnd run of the pair.
 * @param {{source: string | null} | undefined} startRecord - The start record of the new session.
 * @returns {boolean} True when the pair must yield a link.
 */
export const linkRequired = (endRun, startRecord) => withinEndDeadline(endRun) && startRecord?.source === 'clear';

/**
 * Checks the link of a /clear pair, which must exist when both entries ran within their bounds and may be missing otherwise.
 *
 * @param {{durationMs: number}} endRun - The SessionEnd run of the pair.
 * @param {{source: string | null} | undefined} startRecord - The start record of the new session.
 * @param {object | undefined} link - The link record, or undefined when it is missing.
 * @param {(link: object) => void} check - The checks of a present link, which must name the right predecessor.
 * @returns {boolean} True when the link exists.
 * @throws {import('node:assert').AssertionError} When both entries ran within their bounds without a link, or the check fails.
 */
export const checkLink = (endRun, startRecord, link, check) => {
  if (link === undefined) {
    assert.ok(!linkRequired(endRun, startRecord), `the SessionEnd ran ${Math.round(endRun.durationMs)} ms, within its deadline, and the SessionStart read its input, yet the pair left no link`);
    return false;
  }
  check(link);
  return true;
};

/**
 * Builds the environment variable that delays the startup of a Node.js entry, as a loaded machine delays it.
 *
 * The delay runs after the process clock of Node.js starts and before the entry script runs, so the
 * entry counts it in its own uptime.
 *
 * @param {number} ms - The delay in milliseconds.
 * @returns {{NODE_OPTIONS: string}} The variable.
 */
export const slowStartEnv = (ms) => {
  const sleep = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});`;
  // WHY: NODE_OPTIONS splits its value at spaces, so the preloaded module travels as an encoded data URL.
  return { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(sleep)}` };
};

/**
 * Checks a record that a SessionEnd run must leave when it ends within its deadline and may skip after it.
 *
 * @param {{durationMs: number}} run - The SessionEnd run.
 * @param {object | undefined} record - The record, or undefined when it is missing.
 * @param {string} label - The name of the record for the failure text.
 * @param {(record: object) => void} check - The checks of a present record.
 * @returns {boolean} True when the record exists.
 * @throws {import('node:assert').AssertionError} When the run ended within its deadline without the record, or the check fails.
 */
export const checkEndRecord = (run, record, label, check) => {
  if (record === undefined) {
    assert.ok(!withinEndDeadline(run), `the SessionEnd run ended after ${Math.round(run.durationMs)} ms, within its deadline, yet left no ${label}`);
    return false;
  }
  check(record);
  return true;
};

const HEX = '0123456789abcdef';

/**
 * Draws a random UUID in lowercase from a seeded generator.
 *
 * @param {() => number} random - The generator.
 * @returns {string} The UUID.
 */
export const uuidOf = (random) => {
  const hex = (length) => Array.from({ length }, () => HEX[Math.floor(random() * 16)]).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
};

/**
 * Builds the environment of a hook entry for a fixture runtime.
 *
 * @param {{env: Record<string, string>, data: string}} runtime - The fixture runtime.
 * @param {Record<string, string>} [extra] - Further variables.
 * @returns {Record<string, string>} The environment.
 */
export const hookEnv = (runtime, extra = {}) => ({ ...runtime.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: runtime.data, ...extra });

/**
 * Builds a SessionStart hook input.
 *
 * @param {{sessionId: string, source: string, cwd: string, transcriptPath?: string, scratchpadDir?: string}} fields - The input fields.
 * @returns {object} The input.
 */
export const startInput = ({ sessionId, source, cwd, transcriptPath = null, scratchpadDir = null }) => ({
  session_id: sessionId,
  hook_event_name: 'SessionStart',
  source,
  cwd,
  transcript_path: transcriptPath,
  ...(scratchpadDir ? { scratchpad_dir: scratchpadDir } : {}),
});

/**
 * Builds a SessionEnd hook input.
 *
 * @param {{sessionId: string, reason: string, cwd?: string}} fields - The input fields.
 * @returns {object} The input.
 */
export const endInput = ({ sessionId, reason, cwd }) => ({ session_id: sessionId, hook_event_name: 'SessionEnd', reason, ...(cwd ? { cwd } : {}) });

/**
 * Builds one step of the fake host for a fixture runtime.
 *
 * The environment carries CLAUDE_CODE_SESSION_ID with the session_id of the input, as Claude Code
 * sets it, so an entry that misses its input bound still records under its session.
 *
 * @param {{env: Record<string, string>, data: string, repo: string}} runtime - The fixture runtime.
 * @param {'SessionStart' | 'SessionEnd'} event - The hook event.
 * @param {object | null} input - The hook input; null writes nothing to stdin.
 * @param {{env?: Record<string, string>, unread?: boolean, delayMs?: number}} [options] - Further variables of the entry and the other fields of the step.
 * @returns {HostStep} The step, which runs in the repository of the runtime.
 */
export const hostStep = (runtime, event, input, { env = {}, ...rest } = {}) => ({
  event,
  input,
  env: hookEnv(runtime, { ...(input?.session_id ? { CLAUDE_CODE_SESSION_ID: input.session_id } : {}), ...env }),
  cwd: runtime.repo,
  ...rest,
});

/**
 * Gives the folder that holds the session folders of a fixture runtime.
 *
 * @param {{stateRoot: string}} runtime - The fixture runtime.
 * @returns {string} The sessions folder.
 */
export const sessionsDir = (runtime) => join(runtime.stateRoot, 'sessions');

/**
 * Lists the file names of the clear halves of a fixture runtime.
 *
 * @param {{stateRoot: string}} runtime - The fixture runtime.
 * @returns {string[]} The names in sorted order; empty while no half exists.
 */
export const clearHalves = (runtime) => (existsSync(join(runtime.stateRoot, 'clear-halves')) ? readdirSync(join(runtime.stateRoot, 'clear-halves')).sort() : []);

// WHY: a fake host runs every entry of one plan as its own child, so the entries see the host pid as their parent, as both /clear entries of one Claude Code process do.
const HOST_SCRIPT = `
import { spawn } from 'node:child_process';
const [entry] = process.argv.slice(1);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const plan = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const runStep = (step) => new Promise((resolve) => {
  const started = performance.now();
  const child = spawn(process.execPath, [entry, step.event], { env: step.env, cwd: step.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {});
  if (step.input !== null) child.stdin.write(JSON.stringify(step.input));
  if (!step.unread) child.stdin.end();
  child.on('close', (status) => {
    child.stdin.destroy();
    resolve({ status, stdout, stderr, durationMs: performance.now() - started });
  });
});
const results = [];
if (plan.concurrent) {
  results.push(...(await Promise.all(plan.steps.map(async (step) => { await sleep(step.delayMs ?? 0); return runStep(step); }))));
} else {
  for (const step of plan.steps) {
    await sleep(step.delayMs ?? 0);
    results.push(await runStep(step));
  }
}
process.stdout.write(JSON.stringify({ hostPid: process.pid, results }));
`;

/**
 * One step of a fake host: a hook event with its input.
 *
 * @typedef {object} HostStep
 * @property {'SessionStart' | 'SessionEnd'} event - The hook event.
 * @property {object | null} input - The hook input; null writes nothing to stdin.
 * @property {boolean} [unread] - Whether stdin stays open, so the entry misses its input bound.
 * @property {number} [delayMs] - The pause before the step.
 * @property {Record<string, string>} env - The environment of the entry.
 * @property {string} cwd - The working folder of the entry.
 */

/**
 * Runs hook entries as children of one fake host process and reports the host pid and each run.
 *
 * By default the host and its entries run at the lowest priority, as load generators. A timing
 * measurement turns `lowered` off, because it must see the entries at the priority that the real
 * host gives them.
 *
 * @param {HostStep[]} steps - The steps.
 * @param {{concurrent?: boolean, lowered?: boolean}} [options] - Whether the steps start together, each after its own delay, and whether the host runs at the lowest priority.
 * @returns {Promise<{hostPid: number, results: {status: number, stdout: string, stderr: string, durationMs: number}[]}>} The host pid and the runs.
 */
export const runHost = (steps, { concurrent = false, lowered = true } = {}) =>
  new Promise((resolve, reject) => {
    // WHY: the plan travels on stdin, because Linux refuses a single argument longer than 32 pages (MAX_ARG_STRLEN) and the plan of a timing run exceeds it.
    const started = spawn(process.execPath, ['--input-type=module', '-e', HOST_SCRIPT, SESSION_HOOK], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    started.stdin.end(JSON.stringify({ steps, concurrent }));
    const host = lowered ? lowPriority(started) : started;
    let stdout = '';
    let stderr = '';
    host.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    host.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    host.on('close', (status) => {
      if (status !== 0) return reject(new Error(`fake host exited ${status}: ${stderr}`));
      return resolve(JSON.parse(stdout));
    });
  });
