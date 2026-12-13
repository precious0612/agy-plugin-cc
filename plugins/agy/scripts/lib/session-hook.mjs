// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Answers the session lifecycle hook events by running the named steps of the modules that own them, in a fixed order. */

import process from 'node:process';
import * as gateHook from './gate-hook.mjs';
import { keepLauncher, startNotices } from './launcher-registry.mjs';
import * as reaper from './reaper.mjs';
import { hookContext, recordSessionEnd, recordSessionStart } from './session-records.mjs';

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
 * Runs one SessionStart duty after the start record, so that its failure skips none of the duties after it.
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

const sessionStart = async (input, context) => {
  // WHY: the start record and the start half come first, so the later duties cannot drop them and the first mark can use a fresh link.
  recordSessionStart(input, context);
  const notices = startNotices(context);
  await runDuty('stable launcher', () => keepLauncher(context.pluginRoot, context.dataDir));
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
 * SessionStart first writes a numbered start record with its start half, then checks the
 * substituted plugin paths, keeps the stable launcher, scans the live index and takes the first
 * turn mark, each step from the module that owns it. A failed later step goes to stderr and skips
 * none of the others. SessionEnd writes a numbered end record and ends no job.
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
