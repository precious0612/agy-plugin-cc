// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Implements the companion command-line contract that every subcommand handler shares. */

import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { PLUGIN_ROOT } from '../assets.mjs';
import { canonicalSessionId } from '../session-links.mjs';
import { readStartRecords } from '../state-sessions.mjs';
import { checkStateRootArgument, isWriteRefused, openRoot, probeWritable } from '../state.mjs';

/**
 * The argv grammar and the entry of one subcommand handler module.
 *
 * @typedef {object} HandlerModule
 * @property {import('../args.mjs').Grammar} grammar - The argv grammar of the subcommand.
 * @property {(options: Record<string, string | boolean>, env: Record<string, string | undefined>) => number | Promise<number>} run - Runs the subcommand and returns its exit status.
 */

/**
 * A typed command error that stderr or the `--json` output carries.
 *
 * @typedef {{type: string, message: string, missing?: boolean, reason?: string}} CommandError
 */

export { COMPANION_ENTRY } from '../assets.mjs';

/** The value flags that the public subcommands with raw arguments accept. */
export const COMMON_VALUES = Object.freeze({ 'state-root': 'path', session: 'text', args: 'text', 'args-file': 'path' });

/**
 * Builds a usage error.
 *
 * @param {string} message - The plugin text of the error.
 * @returns {CommandError} The error.
 */
export const usageError = (message) => ({ type: 'usage_error', message });

/**
 * Draws a rendering nonce that agy never sees.
 *
 * @returns {string} 16 hex characters.
 */
export const nonce = () => randomBytes(8).toString('hex');

/**
 * Waits for a number of milliseconds.
 *
 * @param {number} ms - The wait.
 * @returns {Promise<void>} Settles after the wait.
 */
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Prints a successful result as JSON or as text.
 *
 * @param {boolean} json - Whether the call asked for `--json`.
 * @param {object} payload - The JSON payload.
 * @param {string} text - The text output.
 * @returns {number} The exit status 0.
 */
export const report = (json, payload, text) => {
  process.stdout.write(json ? `${JSON.stringify(payload)}\n` : text);
  return 0;
};

/**
 * Prints a rendered launch result, with a first-run notice when this is a fresh text launch.
 *
 * @param {boolean} json - Whether the call asked for `--json`.
 * @param {object} payload - The JSON payload.
 * @param {string} text - The fully rendered text body.
 * @param {string | null} stateRoot - The state root of a fresh launch, or null for a recorded launch.
 * @param {(stateRoot: string) => string | null} takeNotice - Takes the first-run marker for the state root.
 * @returns {number} The exit status 0.
 */
export const reportLaunch = (json, payload, text, stateRoot, takeNotice) => {
  const notice = !json && stateRoot !== null ? takeNotice(stateRoot) : null;
  return report(json, payload, notice ? `${notice}\n\n${text}` : text);
};

/**
 * Prints a command error and returns its exit status.
 *
 * Text mode prints `<type>: <message>` on stderr, except `sandbox_retry`, which goes to stdout so
 * that Claude reads it. The inject form prints every error as text on stdout and exits 0, because a
 * non-zero exit of a `!` line aborts the command.
 *
 * @param {boolean} json - Whether the call asked for `--json`.
 * @param {CommandError} error - The error.
 * @param {{inject?: boolean}} [mode] - The output form of the call.
 * @returns {number} The exit status: 1, or 0 under the inject form.
 */
export const fail = (json, error, { inject = false } = {}) => {
  if (inject) {
    process.stdout.write(`${error.type}: ${error.message}\n`);
    return 0;
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
  // WHY: a sandbox stop explains a choice of the user, so it goes to stdout, which Claude shows, in text mode too.
  else if (error.type === 'sandbox_retry') process.stdout.write(`${error.message}\n`);
  else process.stderr.write(`${error.type}: ${error.message}\n`);
  return 1;
};

/**
 * Resolves the owning session id from `--session`, or from CLAUDE_CODE_SESSION_ID when the value is missing or unsubstituted.
 *
 * A session id counts only in the UUID form, lowercased before any use, so one session keeps one
 * folder whatever case the host gives; any other value counts as no session.
 *
 * @param {string | undefined} value - The `--session` value.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {string | null} The lowercased session id, or null.
 */
export const sessionOf = (value, env) => {
  const id = value && !value.includes('$') ? value : env.CLAUDE_CODE_SESSION_ID;
  return canonicalSessionId(id);
};

/** The name pattern of an arguments file that Claude writes with the Write tool. */
export const ARGS_FILE_NAME = /^agy-args-[A-Za-z0-9]{1,64}\.txt$/;
/** The byte limit of an arguments file. */
export const ARGS_FILE_LIMIT = 64 * 1024;
// WHY: an inbox file outlives a session that never launched its review; a day is the provisional bound.
const INBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const realOrNull = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

const scratchpadFolders = (stateRoot, sessionId) => {
  if (!stateRoot || !sessionId) return [];
  try {
    return readStartRecords(stateRoot, sessionId).map((record) => record.scratchpadDir).filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * Lists the folders whose arguments files the companion accepts: the session scratchpads and `state/inbox/`, as real paths.
 *
 * @param {string | undefined} stateRoot - The `--state-root` value.
 * @param {string | null} sessionId - The owning session id.
 * @returns {string[]} The real paths of the accepted folders.
 */
const acceptedFolders = (stateRoot, sessionId) =>
  [...scratchpadFolders(stateRoot, sessionId), ...(stateRoot ? [join(stateRoot, 'inbox')] : [])].map(realOrNull).filter(Boolean);

const refusal = (message) => ({ ok: false, error: usageError(message) });

/**
 * Reads an arguments file under the folder, name, type and size rules, without following links.
 *
 * @param {string} path - The `--args-file` value.
 * @param {string[]} folders - The real paths of the accepted folders.
 * @returns {{ok: true, text: string, path: string} | {ok: false, error: import('./cli-contract.mjs').CommandError}} The text and the path, or the refusal.
 */
export const readArgsFile = (path, folders) => {
  if (!ARGS_FILE_NAME.test(basename(path))) return refusal('The arguments file name must match agy-args-<letters and digits>.txt.');
  const folder = realOrNull(dirname(path));
  if (!folder || !folders.includes(folder)) return refusal('The arguments file must sit in the session scratchpad or in the state inbox.');
  const shape = (() => {
    try {
      return lstatSync(path);
    } catch {
      return null;
    }
  })();
  if (!shape || !shape.isFile()) return refusal('The arguments file must be a regular file.');
  if (shape.size > ARGS_FILE_LIMIT) return refusal('The arguments file is larger than 64 KiB.');
  let fd;
  try {
    fd = openSync(path, OPEN_FLAGS);
  } catch {
    return refusal('The arguments file cannot be opened without following a link.');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return refusal('The arguments file must be a regular file.');
    const buffer = Buffer.alloc(ARGS_FILE_LIMIT + 1);
    const bytes = readSync(fd, buffer, 0, ARGS_FILE_LIMIT + 1, 0);
    if (bytes > ARGS_FILE_LIMIT) return refusal('The arguments file is larger than 64 KiB.');
    return { ok: true, text: buffer.subarray(0, bytes).toString('utf8'), path: join(folder, basename(path)) };
  } finally {
    closeSync(fd);
  }
};

/**
 * Removes the arguments files of the state inbox that are older than a day, regular files only.
 *
 * @param {string | undefined} stateRoot - The `--state-root` value.
 * @param {number} nowMs - The current time in milliseconds.
 * @returns {number} The count of removed files.
 */
export const pruneInbox = (stateRoot, nowMs) => {
  const inbox = stateRoot ? join(stateRoot, 'inbox') : null;
  if (!inbox || !realOrNull(inbox)) return 0;
  return readdirSync(inbox).filter((name) => {
    if (!ARGS_FILE_NAME.test(name)) return false;
    const path = join(inbox, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || nowMs - stat.mtimeMs <= INBOX_MAX_AGE_MS) return false;
    unlinkSync(path);
    return true;
  }).length;
};

/**
 * Reads the raw slash-command arguments from `--args`, or from `--args-file` under the folder, name, type and size rules, and leaves the file in place.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} [env] - The environment of the call, for the session id of the scratchpad.
 * @returns {{ok: true, text: string, path: string | null} | {ok: false, error: CommandError}} The text with the checked file path, or the refusal.
 */
export const readArguments = (options, env = process.env) => {
  if (options.args !== undefined && options['args-file'] !== undefined) return refusal('Pass --args or --args-file, not both.');
  if (options['args-file'] === undefined) return { ok: true, text: options.args ?? '', path: null };
  // WHY: the read of an arguments file also removes it and old files of the inbox, so the folder must be the one of this plugin first.
  const checked = checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  if (!checked.ok) return checked;
  return readArgsFile(options['args-file'], acceptedFolders(options['state-root'], sessionOf(options.session, env)));
};

/**
 * Reads the raw slash-command arguments from `--args`, or from `--args-file` under the folder, name, type and size rules, which it removes after the read.
 *
 * A consumed arguments file also prunes the inbox files older than a day.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} [env] - The environment of the call, for the session id of the scratchpad.
 * @param {{deferRefusedWrite?: boolean}} [mode] - Whether an arguments file may remain when cleanup is refused.
 * @returns {{text: string} | {error: CommandError}} The raw text, or a usage error.
 */
export const rawArgumentsOf = (options, env = process.env, { deferRefusedWrite } = {}) => {
  const read = readArguments(options, env);
  if (!read.ok) return { error: read.error };
  if (read.path) {
    try {
      unlinkSync(read.path);
      pruneInbox(options['state-root'], Date.now());
    } catch (error) {
      if (!deferRefusedWrite || !isWriteRefused(error)) throw error;
    }
  }
  return { text: read.text };
};

/**
 * Opens the state root for a call that writes it: the argument check, the root checks with creation and the write probe.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @returns {{ok: true, root: string} | {ok: false, error: CommandError}} The opened root, or the refusal.
 */
export const openForWrite = (options) => {
  const checked = checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  if (!checked.ok) return checked;
  const opened = openRoot(options['state-root'], { create: true });
  if (!opened.ok) return opened;
  const probed = probeWritable(opened.root);
  return probed.ok ? opened : probed;
};

/**
 * Opens the state root for a call that only reads it; a missing root is not created.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @returns {{ok: true, root: string} | {ok: false, error: CommandError}} The opened root, or the refusal.
 */
export const openForRead = (options) => {
  const checked = checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  return checked.ok ? openRoot(options['state-root'], { create: false }) : checked;
};
