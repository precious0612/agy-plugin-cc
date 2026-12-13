// SPDX-License-Identifier: Apache-2.0
/** @file Records the session lifecycle events of one Claude Code session in the state root, from the hook input. */

import { join } from 'node:path';
import process from 'node:process';
import { canonicalSessionId, lineage, pair, snapshotOf } from './session-links.mjs';
import { claimHalf, createEndRecord, createHalf, createLink, createStartRecord, halfName, listHalves, readLinks } from './state-sessions.mjs';
import { SCHEMA_VERSION, checkStateRootArgument, openRoot } from './state.mjs';
import { workspaceKey } from './workspace.mjs';

/**
 * The internal deadline of the SessionEnd entry in milliseconds, counted from the start of its process.
 *
 * The host gives SessionEnd 1.5 s in all; 800 ms from the process start leaves room for Node.js
 * startup and exit. The entry skips every step that would start after the deadline.
 */
export const SESSION_END_DEADLINE_MS = 800;

/**
 * The values that every session-hook step receives.
 *
 * @typedef {object} HookContext
 * @property {string} pluginRoot - CLAUDE_PLUGIN_ROOT of the hook process.
 * @property {string} dataDir - CLAUDE_PLUGIN_DATA of the hook process.
 * @property {string} stateRoot - The state root inside the data folder.
 * @property {Record<string, string | undefined>} env - The environment of the hook process.
 */

const openSessionRoot = (context, sessionId) => {
  if (sessionId === null || !checkStateRootArgument(context.stateRoot, context.pluginRoot).ok) return null;
  return openRoot(context.stateRoot, { create: true }).ok ? context.stateRoot : null;
};

// WHY: an unread input names no session, and CLAUDE_CODE_SESSION_ID equals the session_id of the hook input.
const sessionOfInput = (input, context) => canonicalSessionId(input.unread ? context.env?.CLAUDE_CODE_SESSION_ID : input.session_id);

const keyOfFolder = (cwd) => {
  if (typeof cwd !== 'string' || cwd === '') return null;
  try {
    return workspaceKey(cwd).key;
  } catch {
    return null;
  }
};

const withinDeadline = () => process.uptime() * 1000 < SESSION_END_DEADLINE_MS;

const linkOf = (root, own, partner, completedBy) => {
  const [end, start] = own.side === 'end' ? [own, partner] : [partner, own];
  const clearedAtMs = Math.min(end.atMs, start.atMs);
  const predecessorLineage = lineage(end.sessionId, readLinks(root, end.sessionId));
  return {
    schemaVersion: SCHEMA_VERSION,
    sessionId: start.sessionId,
    predecessorId: end.sessionId,
    clearedAtMs,
    lineage: snapshotOf(start.sessionId, end.sessionId, clearedAtMs, predecessorLineage),
    hostPid: own.hostPid,
    endHalfAtMs: end.atMs,
    startHalfAtMs: start.atMs,
    completedBy,
  };
};

// WHY: the partner claim comes first, so of two entries that complete one pair only one goes on, and a lost rename means the partner entry finished it.
const completePair = (root, own, completedBy) => {
  const { partner } = pair({ ...own, name: halfName(own), claimed: false }, listHalves(root), Date.now());
  if (!partner || !claimHalf(root, partner.name)) return false;
  claimHalf(root, halfName(own));
  return createLink(root, linkOf(root, own, partner, completedBy));
};

const newHalf = (side, sessionId, cwd) => ({
  schemaVersion: SCHEMA_VERSION,
  side,
  sessionId,
  hostPid: process.ppid,
  atMs: Date.now(),
  workspaceKey: keyOfFolder(cwd),
});

/**
 * Writes the numbered start record of the session in the hook input and, for the source clear, its clear half with the pairing.
 *
 * An unread input takes the session id from CLAUDE_CODE_SESSION_ID, records the source `unread`
 * and creates no half, because a missing link is safer than a wrong one. A session id in either
 * case names the lowercase folder.
 *
 * @param {object} input - The SessionStart hook input, or `{unread: true}` when it missed its bound.
 * @param {HookContext} context - The hook context.
 * @returns {string | null} The path of the start record, or null when the session id or the root is not usable.
 */
export const recordSessionStart = (input, context) => {
  const sessionId = sessionOfInput(input, context);
  const root = openSessionRoot(context, sessionId);
  if (!root) return null;
  const cwd = input.unread ? null : input.cwd ?? null;
  const path = createStartRecord(root, sessionId, {
    schemaVersion: SCHEMA_VERSION,
    sessionId,
    source: input.unread ? 'unread' : input.source ?? null,
    transcriptPath: input.unread ? null : input.transcript_path ?? null,
    scratchpadDir: input.unread ? null : input.scratchpad_dir ?? null,
    cwd,
    workspaceKey: keyOfFolder(cwd),
    hostPid: process.ppid,
    at: new Date().toISOString(),
  });
  if (!input.unread && input.source === 'clear') {
    const half = newHalf('start', sessionId, cwd);
    if (createHalf(root, half)) completePair(root, half, 'SessionStart');
  }
  return path;
};

/**
 * Writes the numbered end record of the session in the hook input and, for the reason clear, its clear half with the pairing. It acts on no job.
 *
 * The entry keeps an internal deadline of 800 ms from the process start and skips each step that
 * would start after it. The end half comes first, because the link depends on it. An unread input
 * takes the session id from CLAUDE_CODE_SESSION_ID, records the reason `unread` and creates no half.
 *
 * @param {object} input - The SessionEnd hook input, or `{unread: true}` when it missed its bound.
 * @param {HookContext} context - The hook context.
 * @returns {string | null} The path of the end record, or null when the session id or the root is not usable or the deadline passed.
 */
export const recordSessionEnd = (input, context) => {
  const sessionId = sessionOfInput(input, context);
  if (!withinDeadline()) return null;
  const root = openSessionRoot(context, sessionId);
  if (!root) return null;
  const clear = !input.unread && input.reason === 'clear';
  const half = clear && withinDeadline() ? newHalf('end', sessionId, input.cwd ?? null) : null;
  const created = half ? createHalf(root, half) : null;
  const path = withinDeadline()
    ? createEndRecord(root, sessionId, {
        schemaVersion: SCHEMA_VERSION,
        sessionId,
        reason: input.unread ? 'unread' : input.reason ?? null,
        hostPid: process.ppid,
        at: new Date().toISOString(),
      })
    : null;
  if (created && withinDeadline()) completePair(root, half, 'SessionEnd');
  return path;
};

/**
 * Builds the hook context from the environment of the hook process.
 *
 * @param {Record<string, string | undefined>} env - The environment.
 * @returns {HookContext} The context.
 */
export const hookContext = (env) => ({
  pluginRoot: env.CLAUDE_PLUGIN_ROOT,
  dataDir: env.CLAUDE_PLUGIN_DATA,
  stateRoot: join(env.CLAUDE_PLUGIN_DATA, 'state'),
  env,
});
