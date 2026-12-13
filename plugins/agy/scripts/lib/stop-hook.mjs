// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Runs the checks of the Stop hook that come before any gate module loads, starting with the fast path. */

// WHY: the entry guard names only the bare built-in specifiers that every Node.js resolves, so this module keeps the same form.
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import process from 'process';

/**
 * The Stop hook input, as Claude Code writes it on stdin. Fields that the input lacks stay absent.
 *
 * @typedef {object} StopInput
 * @property {string} [session_id] - The session id.
 * @property {string} [transcript_path] - The transcript path; the gate takes no review input from it.
 * @property {string} [cwd] - The working folder of the session.
 * @property {string} [hook_event_name] - The event name, Stop.
 * @property {boolean} [stop_hook_active] - Whether Claude continues because a Stop hook blocked.
 * @property {string} [last_assistant_message] - Claude's last message, which the gate masks and cuts to 16 KiB.
 * @property {string} [prompt_id] - The prompt id, a posture fact of the gate request.
 * @property {unknown[]} [background_tasks] - The background tasks, counted in the gate request.
 * @property {string} [permission_mode] - The permission mode, a posture fact of the gate request.
 */

/**
 * The read of the Stop input within its bound.
 *
 * @typedef {object} StopInputRead
 * @property {'read' | 'timeout' | 'invalid'} status - Whether the input ended and parsed within the bound.
 * @property {StopInput | null} input - The parsed input, or null unless the status is read.
 */

/**
 * Tells whether any workspace of the data folder holds a `gate.json`.
 *
 * The check reads only folder names and file existence. It reads no stdin, writes no file and
 * starts no process, so the Stop event stays cheap while the gate is off everywhere.
 *
 * @param {string} dataDir - The plugin data folder.
 * @returns {boolean} True when at least one workspace enables the gate.
 */
export const gateEnabledAnywhere = (dataDir) => {
  const workspaces = join(dataDir, 'state', 'workspaces');
  try {
    return readdirSync(workspaces).some((name) => !name.startsWith('.') && existsSync(join(workspaces, name, 'gate.json')));
  } catch {
    return false;
  }
};

/** The bound of the Stop input read, in milliseconds. */
export const INPUT_BOUND_MS = 2000;

/**
 * Reads the Stop input until the end of input, for at most the bound.
 *
 * The read runs only after the fast path found a `gate.json` somewhere, so the disabled path
 * reads no stdin. The stream is destroyed when the read ends, so an open stdin keeps no process
 * alive. Empty input reads as an empty object.
 *
 * @param {NodeJS.ReadableStream} stream - The stdin of the hook process.
 * @param {number} boundMs - The read bound in milliseconds, 2,000 for Stop.
 * @returns {Promise<StopInputRead>} The read.
 */
export const readStopInput = (stream, boundMs) =>
  new Promise((resolve) => {
    const chunks = [];
    const state = { settled: false };
    const settle = (status) => {
      if (state.settled) return;
      state.settled = true;
      clearTimeout(timer);
      stream.removeAllListeners('data');
      if (typeof stream.destroy === 'function') stream.destroy();
      if (status !== 'read') return resolve({ status, input: null });
      const text = Buffer.concat(chunks).toString('utf8').trim();
      try {
        const parsed = text === '' ? {} : JSON.parse(text);
        return resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? { status: 'read', input: parsed } : { status: 'invalid', input: null });
      } catch {
        return resolve({ status: 'invalid', input: null });
      }
    };
    const timer = setTimeout(() => settle('timeout'), boundMs);
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.once('end', () => settle('read'));
    stream.once('error', () => settle('invalid'));
  });

const nonEmpty = (value) => typeof value === 'string' && value !== '';

/**
 * Finds the workspace of a Stop without a git process: input.cwd, else CLAUDE_PROJECT_DIR, else the process cwd.
 *
 * After a read timeout the input is null, so the workspace comes from CLAUDE_PROJECT_DIR or the
 * process cwd. The key function loads only when this check runs. The first candidate that is set
 * decides; when it does not resolve, the Stop has no workspace.
 *
 * @param {StopInput | null} input - The Stop input, or null when the read failed.
 * @param {Record<string, string | undefined>} env - The environment of the hook process.
 * @param {string} processCwd - The working folder of the hook process.
 * @returns {Promise<{root: string, key: string} | null>} The workspace, or null when no candidate folder resolves.
 */
export const inputWorkspace = async (input, env, processCwd) => {
  const candidate = [input?.cwd, env.CLAUDE_PROJECT_DIR, processCwd].find(nonEmpty);
  if (!candidate) return null;
  const { workspaceKey } = await import('./workspace.mjs');
  try {
    return workspaceKey(candidate);
  } catch {
    return null;
  }
};

/**
 * Tells whether one workspace of the data folder holds a `gate.json`, by existence only.
 *
 * @param {string} dataDir - The plugin data folder.
 * @param {string} workspaceKey - The workspace key.
 * @returns {boolean} True when the workspace holds `gate.json`.
 */
export const gateEnabledIn = (dataDir, workspaceKey) =>
  typeof workspaceKey === 'string' && !/[\\/]|^\.\.?$/.test(workspaceKey) && existsSync(join(dataDir, 'state', 'workspaces', workspaceKey, 'gate.json'));

const SILENT = Object.freeze({ stdout: '', stderr: '' });

const errorOutput = async (error) => {
  const label = error?.name && error.name !== 'Error' ? error.name : 'stop_hook';
  const policy = await import('./gate-policy.mjs');
  return { stdout: policy.renderOutput(policy.internalErrorDecision(label)), stderr: `agy stop hook: ${error?.message ?? String(error)}\n` };
};

/**
 * Answers one Stop event.
 *
 * While no workspace enables the gate, the event ends without output and without a stdin read.
 * Otherwise the entry reads the input within 2 s, finds the workspace of the input, and ends
 * without output when that workspace holds no `gate.json`. Only then does the gate module load. A
 * read that times out or does not parse allows the stop, with a notice only when the fallback
 * workspace holds `gate.json`. Every error allows the stop with one notice and exit status 0.
 *
 * @param {Record<string, string | undefined>} env - The environment of the hook process.
 * @param {{stdin?: NodeJS.ReadableStream, cwd?: string, clock?: () => number}} [io] - The stdin, the working folder and the clock of the entry; the process values by default.
 * @returns {Promise<{stdout: string, stderr: string}>} The texts for stdout and stderr; both empty on the fast path.
 */
export const runStopHook = async (env, io = {}) => {
  const dataDir = env.CLAUDE_PLUGIN_DATA;
  if (!gateEnabledAnywhere(dataDir)) return SILENT;
  try {
    // WHY: the working folder can be gone, and then reading it throws; inside the try that error allows the stop with its notice.
    const cwd = io.cwd ?? process.cwd();
    const read = await readStopInput(io.stdin ?? process.stdin, INPUT_BOUND_MS);
    if (read.status !== 'read') {
      const fallback = await inputWorkspace(null, env, cwd);
      if (!fallback || !gateEnabledIn(dataDir, fallback.key)) return SILENT;
      const policy = await import('./gate-policy.mjs');
      return { stdout: policy.renderOutput(policy.inputTimeoutDecision(true)), stderr: '' };
    }
    const workspace = await inputWorkspace(read.input, env, cwd);
    if (!workspace || !gateEnabledIn(dataDir, workspace.key)) return SILENT;
    const gateHook = await import('./gate-hook.mjs');
    if (!gateHook.ACTIVE) return { stdout: '', stderr: 'agy: a workspace enables the review gate, but this plugin version cannot run it.\n' };
    return await gateHook.runGatedStop(read.input, dataDir, io.clock ?? (() => process.uptime() * 1000), { env, cwd });
  } catch (error) {
    return errorOutput(error);
  }
};
