// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Reads one job folder into its view and writes `reap.json` when the reader finds no live worker for an open job. */

import { dirname, join } from 'node:path';
import { LAUNCH_BOUND_MS, isoToMs, jobView, reapDecision } from './job-control.mjs';
import { pidAlive } from './process.mjs';
import { SCHEMA_VERSION, createReapedJob, createTerminal, exists, isWriteRefused, readJobFiles, readRecord } from './state.mjs';

/**
 * One observation of a job folder.
 *
 * @typedef {object} Observation
 * @property {import('./job-control.mjs').JobView} view - The job view.
 * @property {import('./job-control.mjs').JobFiles} records - The files that the view folds.
 * @property {boolean} reapPending - Whether a reap remains due but writes were disabled or refused. For a job folder, the second read must confirm the reap.
 * @property {boolean} [wroteReap] - Whether this observation created `reap.json`, so that the caller starts the reaper.
 */

// WHY: a job folder sits at <root>/workspaces/<key>/jobs/<id>, so the live index and the workspace leases are fixed relatives of it.
const workspaceOf = (dir) => dirname(dirname(dir));

const stateRootOf = (dir) => dirname(dirname(workspaceOf(dir)));

const conversationLease = (dir, view) => {
  if (!view.conversationId) return 'none';
  const lease = readRecord(join(workspaceOf(dir), 'leases', `conversation-${view.conversationId}.json`));
  if (lease?.jobId !== view.id) return 'none';
  return view.terminal ? 'held' : 'live';
};

const readerFacts = (dir, files, known, nowMs, query) => {
  const pid = files.launch?.workerPid ?? files.state?.worker?.pid ?? null;
  const base = {
    nowMs,
    workerAlive: pid === null ? null : pidAlive(pid),
    workerIdentity: 'unchecked',
    // WHY: status and result can read the job without the index. Other callers keep their existing index checks.
    liveEntry: !query && exists(join(stateRootOf(dir), 'live', `${files.id}.json`)),
    conversationLease: 'none',
    ...known,
  };
  return known.conversationLease ? base : { ...base, conversationLease: conversationLease(dir, jobView(files, base)) };
};

const writeReap = (dir, view, decision, facts, ageMs) => {
  try {
    const created = createTerminal(join(dir, 'reap.json'), {
      schemaVersion: SCHEMA_VERSION,
      ...decision,
      at: new Date(facts.nowMs).toISOString(),
      evidence: { workerPid: view.workerPid, workerAlive: facts.workerAlive, workerIdentity: facts.workerIdentity, ageMs },
    });
    return { pending: false, created };
  } catch (error) {
    if (isWriteRefused(error)) return { pending: true, created: false };
    if (error.code === 'ENOENT') return { pending: false, created: false };
    throw error;
  }
};

const assessReap = (files, facts) => {
  const view = jobView(files, facts);
  const ageMs = facts.nowMs - files.createdMs;
  const decision =
    files.unreadable.length > 0
      ? null
      : reapDecision(view, { workerAlive: facts.workerAlive, cancelRequested: Boolean(files.cancel), ageMs, workerIdentity: facts.workerIdentity });
  return { view, decision, ageMs };
};

/**
 * Builds the view of one job from its bounded files and the reader facts, and writes a due `reap.json` only when writes are allowed.
 *
 * Before writing a reap or reporting it as pending, the reader checks the files again with the
 * same reader facts. The reap must still be due and the worker pid must match across reads.
 * Two missing pids match so the reader can record a failed launch.
 *
 * A record that stays unreadable after its retry adds a notice and prevents a terminal write.
 * The identity read of the worker is asynchronous, so a caller that reads it passes the answer
 * in `known.workerIdentity`. Otherwise the view keeps its pid probe.
 *
 * @param {string} dir - The job folder.
 * @param {string} id - The job id.
 * @param {{write: boolean, identityRead: boolean, query?: boolean}} options - Whether the reader may write `reap.json`, whether the caller read the worker identity, and whether the call is a status or result query.
 * @param {Partial<import('./job-control.mjs').ReaderFacts>} [known] - Reader facts that the caller already holds, such as the identity read or the clock.
 * @returns {Observation} The view, the files it folds, and the reap facts.
 */
export const observeJob = (dir, id, { write, query = false }, known = {}) => {
  const initial = readJobFiles(dir, id);
  const facts = readerFacts(dir, initial, known, known.nowMs ?? Date.now(), query);
  const first = assessReap(initial, facts);
  if (!first.decision) return { view: first.view, records: initial, reapPending: false, wroteReap: false };
  // WHY: the worker can store its outcome between the first read and the probe. Its files are final
  // only when a recorded worker is gone. Without a recorded pid, the second read only narrows the gap.
  const files = readJobFiles(dir, id);
  const { view, decision, ageMs } = assessReap(files, facts);
  if (!decision || view.workerPid !== first.view.workerPid) return { view, records: files, reapPending: false, wroteReap: false };
  if (!write) return { view, records: files, reapPending: true, wroteReap: false };
  const { pending, created } = writeReap(dir, view, decision, facts, ageMs);
  if (pending) return { view, records: files, reapPending: true, wroteReap: false };
  const after = readJobFiles(dir, id);
  return { view: jobView(after, facts), records: after, reapPending: false, wroteReap: created };
};

/**
 * Builds the view of one job and writes `reap.json` when no live worker serves an open job.
 *
 * @param {string} dir - The job folder.
 * @param {string} id - The job id.
 * @returns {Observation} The view, the records it folds, and whether a reap could not be written.
 */
export const observe = (dir, id) => observeJob(dir, id, { write: true, identityRead: false });

const ticketRequest = (ticket) => ({
  ...ticket.request,
  schemaVersion: SCHEMA_VERSION,
  kind: ticket.request?.kind ?? 'task',
  sessionId: ticket.sessionId,
  workspaceKey: ticket.workspaceKey,
  ticketId: ticket.jobId,
  mintedAt: ticket.mintedAt,
  createdAt: ticket.mintedAt,
  followUp: ticket.followUp ?? null,
});

/**
 * Builds the view of a launch ticket whose job folder does not exist, and creates the folder of a failed launch when writes are allowed.
 *
 * A consumed ticket without a job folder after its expiry plus the launch bound marks a failed
 * launch. The reader then creates the folder exclusively with `request.json` from the ticket and
 * `reap.json` with `launch_failed`, so status keeps the failure after the ticket is gone, and a
 * launcher that loses the folder create spawns no worker. No process of such a job ever ran, so the
 * observation never asks for the reaper.
 *
 * @param {string} workspaceDir - The workspace folder.
 * @param {{state: 'pending' | 'consumed' | 'revoked', ticket: import('./state-tickets.mjs').Ticket}} entry - The ticket and the name it holds.
 * @param {{write: boolean, deferRefusedWrite?: boolean, query?: boolean}} options - Whether the reader may create the folder, whether a refused write leaves the reap pending, and whether the call is a status or result query.
 * @param {number} [nowMs] - The clock of the reader in epoch milliseconds.
 * @returns {Observation} The ticket view, or the view of the folder that exists after the call.
 */
export const observeTicket = (workspaceDir, { state, ticket }, { write, deferRefusedWrite, query = false }, nowMs = Date.now()) => {
  const dir = join(workspaceDir, 'jobs', ticket.jobId);
  if (exists(dir)) return observeJob(dir, ticket.jobId, { write, identityRead: false, query }, { nowMs });
  const files = { ...readJobFiles(dir, ticket.jobId), ticket: { record: ticket, status: state }, createdMs: isoToMs(ticket.mintedAt) ?? nowMs };
  const view = jobView(files, { nowMs, workerAlive: null, workerIdentity: 'unchecked', liveEntry: false, conversationLease: 'none' });
  const failed = state === 'consumed' && (isoToMs(ticket.expiresAt) ?? 0) + LAUNCH_BOUND_MS < nowMs;
  if (!failed) return { view, records: files, reapPending: false, wroteReap: false };
  if (!write) return { view, records: files, reapPending: true, wroteReap: false };
  const reap = { schemaVersion: SCHEMA_VERSION, state: 'failed', failureClass: 'launch_failed', at: new Date(nowMs).toISOString(), evidence: { ticket: 'consumed', expiresAt: ticket.expiresAt } };
  try {
    createReapedJob(workspaceDir, ticket.jobId, ticketRequest(ticket), reap);
  } catch (error) {
    if (!deferRefusedWrite || !isWriteRefused(error)) throw error;
    // WHY: the folder claim still belongs to the winner of mkdir, even if the records could not be written.
    return { view, records: files, reapPending: true, wroteReap: false };
  }
  return observeJob(dir, ticket.jobId, { write: false, identityRead: false, query }, { nowMs });
};
