// SPDX-License-Identifier: Apache-2.0
/** @file Stores launch tickets, whose consumption and revocation are renames that exactly one caller wins. */

import { mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { observeTicket } from './job-reader.mjs';
import { createExclusive, ensureWorkspace, exists, isJobId, readRecord } from './state.mjs';

/**
 * A launch ticket, `workspaces/<key>/tickets/<job id>.json`; `<job id>.consumed` after a launch, `<job id>.revoked` after a cancel.
 *
 * The rescue command mints it once through an exclusive create. Its request never changes. A
 * pending ticket past `expiresAt` stays under its name and launches nothing.
 *
 * @typedef {object} Ticket
 * @property {number} schemaVersion - The record schema version.
 * @property {string} jobId - The id of the job that the launch creates; ASCII, of the form `task-<time>-<random>`.
 * @property {string} sessionId - The session that minted the ticket and owns the job.
 * @property {string} workspaceKey - The key of the workspace.
 * @property {string} mintedAt - The minting time, ISO 8601 in UTC.
 * @property {string} expiresAt - The expiry, 10 min after the minting, ISO 8601 in UTC.
 * @property {import('./task-request.mjs').TaskRequest} request - The frozen request without `jobId`; the launcher writes `request.json` from it.
 * @property {import('./task-request.mjs').FollowUp | null} followUp - The follow-up target, equal to `request.followUp`, or null for a fresh conversation.
 */

const SUFFIXES = Object.freeze({ pending: '.json', consumed: '.consumed', revoked: '.revoked' });
const TICKET_NAME = /^(.+)\.(json|consumed|revoked)$/;
const STATE_OF_EXTENSION = Object.freeze({ json: 'pending', consumed: 'consumed', revoked: 'revoked' });

const ticketsDir = (stateRoot, workspaceKey) => join(stateRoot, 'workspaces', workspaceKey, 'tickets');
const ticketPath = (stateRoot, workspaceKey, jobId, state) => join(ticketsDir(stateRoot, workspaceKey), `${jobId}${SUFFIXES[state]}`);
const jobFolder = (stateRoot, workspaceKey, jobId) => join(stateRoot, 'workspaces', workspaceKey, 'jobs', jobId);

/**
 * Names the ticket name that exists for an id, checking the pending name first, because the renames only ever leave it.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} jobId - The ticket id.
 * @returns {'pending' | 'consumed' | 'revoked' | 'missing'} The name that exists.
 */
const existingName = (stateRoot, workspaceKey, jobId) =>
  ['pending', 'consumed', 'revoked'].find((state) => exists(ticketPath(stateRoot, workspaceKey, jobId, state))) ?? 'missing';

/**
 * Creates a ticket exclusively, unless a ticket or a job folder of its id already exists.
 *
 * The call also creates the workspace folder and its record when they are missing.
 *
 * @param {string} stateRoot - The opened and probed state root.
 * @param {Ticket} ticket - The ticket to store.
 * @returns {{ok: true, path: string} | {ok: false, taken: true}} The created file, or `taken` when the id is in use, so the caller draws a new id.
 * @throws {Error} When the id is malformed, or a folder or the record cannot be written.
 */
export const createTicket = (stateRoot, ticket) => {
  if (!isJobId(ticket.jobId)) throw new Error(`The ticket id ${ticket.jobId} is not a job id.`);
  ensureWorkspace(stateRoot, { key: ticket.workspaceKey, root: ticket.request.workspaceRoot });
  mkdirSync(ticketsDir(stateRoot, ticket.workspaceKey), { recursive: true, mode: 0o700 });
  const taken = { ok: false, taken: true };
  if (exists(jobFolder(stateRoot, ticket.workspaceKey, ticket.jobId))) return taken;
  if (existingName(stateRoot, ticket.workspaceKey, ticket.jobId) !== 'missing') return taken;
  const path = ticketPath(stateRoot, ticket.workspaceKey, ticket.jobId, 'pending');
  return createExclusive(path, ticket) ? { ok: true, path } : taken;
};

/**
 * Reads a ticket under each of its names: pending, consumed or revoked.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} jobId - The ticket id.
 * @returns {{state: 'pending' | 'consumed' | 'revoked' | 'missing', ticket: Ticket | null}} The name that exists and its content; a malformed id, an unreadable record and a record of another id read as missing.
 */
export const readTicket = (stateRoot, workspaceKey, jobId) => {
  if (!isJobId(jobId)) return { state: 'missing', ticket: null };
  for (const state of ['pending', 'consumed', 'revoked']) {
    const ticket = readRecord(ticketPath(stateRoot, workspaceKey, jobId, state));
    // INVARIANT: a record whose id differs from its file name never authorizes a launch of either id.
    if (ticket) return ticket.jobId === jobId ? { state, ticket } : { state: 'missing', ticket: null };
  }
  return { state: 'missing', ticket: null };
};

const readNames = (dir) => {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

/**
 * Reads every ticket file of a workspace with the id and the name state of its file.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {boolean} [includeUnreadable] - Whether to also keep the names of unreadable tickets.
 * @returns {{id: string, state: 'pending' | 'consumed' | 'revoked', ticket: Ticket | null}[]} The tickets and their file names.
 */
const ticketEntries = (stateRoot, workspaceKey, includeUnreadable = false) =>
  readNames(ticketsDir(stateRoot, workspaceKey))
    .filter((name) => !name.startsWith('.'))
    .map((name) => name.match(TICKET_NAME))
    .filter((match) => match && isJobId(match[1]))
    .flatMap(([, id, extension]) => {
      const state = STATE_OF_EXTENSION[extension];
      const ticket = readRecord(ticketPath(stateRoot, workspaceKey, id, state));
      if (ticket?.jobId === id) return [{ id, state, ticket }];
      return includeUnreadable ? [{ id, state, ticket: null }] : [];
    });

/**
 * Lists the tickets of a workspace under all their names.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {{includeUnreadable?: boolean}} [options] - Keep unreadable and mismatched records by file id when resolving a reference.
 * @returns {{id?: string, state: 'pending' | 'consumed' | 'revoked', ticket: Ticket | null}[]} The tickets with the name that each one holds.
 */
export const listTickets = (stateRoot, workspaceKey, { includeUnreadable = false } = {}) =>
  ticketEntries(stateRoot, workspaceKey, includeUnreadable).map(({ id, state, ticket }) => ticket ? { state, ticket } : { id, state, ticket });

/**
 * Renames a pending ticket to another name, or names the name that won instead.
 *
 * @param {string} stateRoot - The opened and probed state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} jobId - The ticket id.
 * @param {'consumed' | 'revoked'} target - The new name.
 * @returns {{ok: true} | {ok: false, found: 'consumed' | 'revoked' | 'missing'}} The rename, or the name that exists instead.
 */
const renamePending = (stateRoot, workspaceKey, jobId, target) => {
  if (!isJobId(jobId)) return { ok: false, found: 'missing' };
  try {
    // INVARIANT: the rename removes the pending name, so a second rename of it fails with ENOENT and only one caller wins.
    renameSync(ticketPath(stateRoot, workspaceKey, jobId, 'pending'), ticketPath(stateRoot, workspaceKey, jobId, target));
    return { ok: true };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const found = existingName(stateRoot, workspaceKey, jobId);
    return { ok: false, found: found === 'pending' ? 'missing' : found };
  }
};

/**
 * Consumes a pending ticket by renaming it to `<job id>.consumed`.
 *
 * The rename removes the pending name, so a racing consumption or revocation fails. A caller whose
 * rename fails reads the other names and learns who won.
 *
 * @param {string} stateRoot - The opened and probed state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} jobId - The ticket id.
 * @returns {{ok: true, ticket: Ticket} | {ok: false, reason: 'used' | 'revoked' | 'missing'}} The consumed ticket, or the name that won.
 * @throws {Error} When the rename fails for another reason than a missing pending name.
 */
export const consumeTicket = (stateRoot, workspaceKey, jobId) => {
  const renamed = renamePending(stateRoot, workspaceKey, jobId, 'consumed');
  if (!renamed.ok) return { ok: false, reason: renamed.found === 'consumed' ? 'used' : renamed.found };
  const ticket = readRecord(ticketPath(stateRoot, workspaceKey, jobId, 'consumed'));
  return ticket?.jobId === jobId ? { ok: true, ticket } : { ok: false, reason: 'missing' };
};

/**
 * Revokes a pending ticket by renaming it to `<job id>.revoked`.
 *
 * @param {string} stateRoot - The opened and probed state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} jobId - The ticket id.
 * @returns {{ok: true} | {ok: false, reason: 'consumed' | 'revoked' | 'missing'}} The revocation, or the name that exists instead.
 * @throws {Error} When the rename fails for another reason than a missing pending name.
 */
export const revokeTicket = (stateRoot, workspaceKey, jobId) => {
  const renamed = renamePending(stateRoot, workspaceKey, jobId, 'revoked');
  return renamed.ok ? { ok: true } : { ok: false, reason: renamed.found };
};

const removeIfPresent = (path) => {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

/**
 * Tells whether a ticket leaves a job folder behind, and creates the `launch_failed` folder of a consumed ticket that has none.
 *
 * A consumed ticket without a job folder is the only record of a launch that never ran. Past its
 * expiry plus the launch bound it becomes the failed job that a writing reader creates, so status
 * keeps the failure after the ticket is gone. Before that bound no folder appears.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {{state: 'pending' | 'consumed' | 'revoked', ticket: Ticket}} entry - The ticket and the name it holds.
 * @returns {boolean} True when the ticket can go: it is not consumed, or its job folder exists.
 */
const launchRecorded = (stateRoot, workspaceKey, { state, ticket }) => {
  if (state !== 'consumed') return true;
  const folder = jobFolder(stateRoot, workspaceKey, ticket.jobId);
  if (exists(folder)) return true;
  observeTicket(join(stateRoot, 'workspaces', workspaceKey), { state, ticket }, { write: true });
  return exists(folder);
};

/**
 * Removes the tickets of a workspace whose expiry lies before a cutoff, under every name.
 *
 * A ticket is consumed or revoked before its expiry, so a cutoff of the retention before now keeps
 * every ticket at least for the retention after its consumption or revocation. A consumed ticket
 * without a job folder first becomes its `launch_failed` job; while no folder exists, it stays.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} cutoff - The cutoff, ISO 8601 in UTC with milliseconds; a ticket expired before it goes.
 * @returns {string[]} The ids of the removed tickets.
 * @throws {Error} When the folder of a failed launch or the removal fails for another reason than a missing file.
 */
export const pruneTickets = (stateRoot, workspaceKey, cutoff) =>
  ticketEntries(stateRoot, workspaceKey)
    .filter(({ ticket }) => typeof ticket.expiresAt === 'string' && ticket.expiresAt < cutoff)
    .filter((entry) => launchRecorded(stateRoot, workspaceKey, entry))
    .filter(({ id, state }) => removeIfPresent(ticketPath(stateRoot, workspaceKey, id, state)))
    .map(({ id }) => id);
