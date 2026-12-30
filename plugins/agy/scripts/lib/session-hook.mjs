// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Answers the session lifecycle hook events by running the named steps of the modules that own them, in a fixed order. */

import process from 'node:process';
import * as gateHook from './gate-hook.mjs';
import * as reaper from './reaper.mjs';
import { hookContext, recordSessionEnd, recordSessionStart } from './session-records.mjs';
import { checkStateRootArgument } from './state.mjs';

// WHY: these characters break the quoting of the command lines into which Claude Code inserts both paths.
const UNSAFE_CHARACTERS = [
  ["'", 'a single quote'],
  ['"', 'a double quote'],
  ['$', 'a dollar sign'],
  ['`', 'a backtick'],
];
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Names the characters of a plugin path that break the quoting of the command lines.
 *
 * @param {string} label - The variable that holds the path.
 * @param {string} path - The path.
 * @returns {string[]} One notice per offending character; empty for a safe path.
 */
const unsafePathNotices = (label, path) => [
  ...UNSAFE_CHARACTERS.filter(([character]) => path.includes(character)).map(
    ([, name]) => `The agy plugin path ${label} (${path}) holds ${name}, which breaks the /agy command lines.`,
  ),
  ...(CONTROL.test(path) ? [`The agy plugin path ${label} holds a control character, which breaks the /agy command lines.`] : []),
];

/**
 * Lists the SessionStart notices of both substituted plugin paths.
 *
 * @param {{pluginRoot: string, dataDir: string}} context - The hook context.
 * @returns {string[]} The notices; empty when both paths are safe.
 */
const startNotices = (context) => [
  ...unsafePathNotices('CLAUDE_PLUGIN_ROOT', context.pluginRoot),
  ...unsafePathNotices('CLAUDE_PLUGIN_DATA', context.dataDir),
];

const INPUT_BOUND_MS = { SessionStart: 1000, SessionEnd: 300 };

const readInput = (boundMs) =>
  new Promise((resolve) => {
    const chunks = [];
    const settle = (unread) => {
      clearTimeout(timer);
      process.stdin.destroy();
      if (unread) return resolve({ unread: true });
      try {
        return resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        return resolve({ unread: true });
      }
    };
    const timer = setTimeout(() => settle(true), boundMs);
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.once('end', () => settle(false));
    process.stdin.once('error', () => settle(true));
  });

/**
 * Runs one duty after the SessionStart record, so that its failure skips none of the duties after it.
 *
 * @param {string} name - The duty name for the stderr line.
 * @param {() => unknown} action - The duty.
 * @returns {Promise<void>} Settles when the duty ended or failed; a failure goes to stderr.
 */
const runDuty = async (name, action) => {
  try {
    await action();
  } catch (error) {
    process.stderr.write(`agy session hook: ${name}: ${error?.message ?? String(error)}\n`);
  }
};

const FOREIGN_FOLDER = 'agy: the data folder that this hook got does not belong to this plugin, so the hook wrote nothing. Reload the plugin or start a new session.';

const sessionStart = async (input, context) => {
  const notices = startNotices(context);
  // WHY: a hook writes outside any sandbox, so no duty touches a folder that is not the data folder of this plugin.
  if (!checkStateRootArgument(context.stateRoot, context.pluginRoot).ok) return `${JSON.stringify({ systemMessage: [...notices, FOREIGN_FOLDER].join(' ') })}\n`;
  // WHY: the first mark can use a fresh link from the start half, so the later duties wait for the start record to succeed.
  recordSessionStart(input, context);
  if (reaper.ACTIVE) await runDuty('live-index scan', () => reaper.scanLiveIndex(context));
  if (gateHook.ACTIVE) await runDuty('first turn mark', () => gateHook.onSessionStart(input, context));
  return notices.length > 0 ? `${JSON.stringify({ systemMessage: notices.join(' ') })}\n` : '';
};

const sessionEnd = (input, context) => {
  recordSessionEnd(input, context);
  return '';
};

/**
 * Answers one SessionStart or SessionEnd event.
 *
 * The entry reads the hook input within a bound: 1 s at SessionStart and 300 ms at SessionEnd.
 * SessionStart checks the plugin paths and stops with a notice when the data folder belongs to
 * another plugin. It then writes a numbered start record with its start half. If that throws,
 * the error goes to the hook entry and the later duties do not run. The live-index scan and first
 * turn mark each log their errors and let the remaining duties run. SessionEnd writes a numbered
 * end record and ends no job.
 *
 * @param {string} event - The hook event name.
 * @param {Record<string, string | undefined>} env - The environment of the hook process.
 * @returns {Promise<string>} The text for stdout; empty when the event has nothing to show.
 */
export const runSessionHook = async (event, env) => {
  if (event !== 'SessionStart' && event !== 'SessionEnd') return '';
  const input = await readInput(INPUT_BOUND_MS[event]);
  const context = hookContext(env);
  return event === 'SessionStart' ? sessionStart(input, context) : sessionEnd(input, context);
};
