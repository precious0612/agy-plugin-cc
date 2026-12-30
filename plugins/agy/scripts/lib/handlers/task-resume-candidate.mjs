// SPDX-License-Identifier: Apache-2.0
/** @file Handles the `task-resume-candidate` subcommand: reports the resume candidate of the session lineage. */

import process from 'node:process';
import { LAUNCH_BOUND_MS, jobView } from '../job-control.mjs';
import { inLineage, lineage } from '../session-links.mjs';
import { readLinks } from '../state-sessions.mjs';
import { listLeases } from '../state-leases.mjs';
import { listTickets } from '../state-tickets.mjs';
import { listJobs, readJobRecords } from '../state.mjs';
import { resumeCandidate } from '../task-request.mjs';
import { workspaceKey } from '../workspace.mjs';
import { COMMON_VALUES, fail, openForRead, report, sessionOf } from './cli-contract.mjs';

/**
 * The functions of other modules that the rescue handlers call to resolve a lineage and a candidate, so a test can replace them.
 *
 * @typedef {object} CandidatePorts
 * @property {(stateRoot: string, sessionId: string) => import('../state-sessions.mjs').SessionLink[]} readLinks - Reads the link records of a session.
 * @property {(sessionId: string | null, links: import('../state-sessions.mjs').SessionLink[]) => import('../session-links.mjs').Lineage} lineage - Builds the lineage of a session.
 * @property {import('../task-request.mjs').LineageMember} inLineage - Decides whether a job belongs to a lineage.
 * @property {(stateRoot: string, workspaceKey: string | null) => {resource: import('../state-leases.mjs').LeaseResource, record: import('../state-leases.mjs').LeaseRecord | null}[]} listLeases - Lists the leases of a workspace.
 * @property {() => string} now - The current time, ISO 8601 in UTC.
 * @property {() => string} cwd - The folder that the call runs in.
 */

/** The ports of the candidate resolution in a real call. */
export const CANDIDATE_PORTS = Object.freeze({
  readLinks,
  lineage,
  inLineage,
  listLeases,
  now: () => new Date().toISOString(),
  cwd: () => process.cwd(),
});

/** The argv grammar of `task-resume-candidate`. */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['json'] });

const followUpView = (followUp) => (followUp ? { jobId: followUp.predecessorId, conversationId: followUp.conversationId } : null);

/**
 * Builds the lineage of a call; a call without a session id has the empty lineage.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string | null} sessionId - The session id of the call.
 * @param {CandidatePorts} ports - The ports of the call.
 * @returns {import('../session-links.mjs').Lineage} The lineage.
 */
export const lineageOf = (stateRoot, sessionId, ports) => ports.lineage(sessionId, sessionId ? ports.readLinks(stateRoot, sessionId) : []);

/**
 * Names the view state of a ticket without a job folder: awaiting launch, expired or launching; a revoked ticket has no view.
 *
 * @param {'pending' | 'consumed' | 'revoked'} state - The name that the ticket holds.
 * @param {import('../state-tickets.mjs').Ticket} ticket - The ticket.
 * @param {string} now - The time of the call, ISO 8601 in UTC.
 * @returns {string | null} The view state, or null.
 */
const ticketViewState = (state, ticket, now) => {
  if (state === 'pending') return now < ticket.expiresAt ? 'awaiting-launch' : 'expired';
  if (state !== 'consumed') return null;
  // WHY: a consumed ticket without a folder past its expiry and the launch bound is a failed launch that no longer drives anything.
  const launchEnd = new Date(Date.parse(ticket.expiresAt) + LAUNCH_BOUND_MS).toISOString();
  return now <= launchEnd ? 'launching' : 'launch_failed';
};

/**
 * Folds the job folders, the tickets without a folder and the conversation leases of a workspace into rescue views.
 *
 * A job view adds the follow-up target, the working folder, the agy version and the write scope of its run. A
 * conversation lease of a non-terminal job reads as live, and one that a terminal job keeps for a
 * surviving agy process reads as held.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} key - The workspace key.
 * @param {CandidatePorts} ports - The ports of the call.
 * @returns {import('../task-request.mjs').RescueView[]} The views.
 */
export const rescueViews = (stateRoot, key, ports) => {
  const records = listJobs(stateRoot, { workspaceKey: key }).map(({ id, dir }) => readJobRecords(dir, id));
  const holders = new Set(
    ports
      .listLeases(stateRoot, key)
      .filter((lease) => lease.resource.kind === 'conversation' && lease.record?.jobId)
      .map((lease) => lease.record.jobId),
  );
  const jobs = records.map((record) => {
    const view = jobView(record);
    const heldBy = view.terminal ? 'held' : 'live';
    const lease = holders.has(view.id) ? heldBy : 'none';
    return Object.freeze({
      ...view,
      followUp: followUpView(record.request?.followUp),
      cwd: record.request?.cwd ?? record.request?.workspaceRoot ?? null,
      agyVersion: record.state?.agy?.version ?? record.result?.facts?.agyVersion ?? null,
      write: record.request?.write ?? null,
      conversationLease: lease,
    });
  });
  const folders = new Set(records.map((record) => record.id));
  const now = ports.now();
  const tickets = listTickets(stateRoot, key)
    .filter(({ ticket }) => !folders.has(ticket.jobId))
    .flatMap(({ state, ticket }) => {
      const viewState = ticketViewState(state, ticket, now);
      if (!viewState) return [];
      return [
        Object.freeze({
          id: ticket.jobId,
          kind: 'task',
          sessionId: ticket.sessionId,
          state: viewState,
          phase: null,
          terminal: false,
          failureClass: null,
          conversationId: null,
          createdAt: ticket.mintedAt,
          workerPid: null,
          source: 'ticket',
          followUp: followUpView(ticket.followUp),
          expiresAt: ticket.expiresAt,
        }),
      ];
    });
  return [...jobs, ...tickets];
};

/**
 * Resolves the resume candidate of the calling session lineage in one workspace.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {{root: string, key: string}} workspace - The workspace of the call.
 * @param {string | null} sessionId - The session id of the call.
 * @param {CandidatePorts} ports - The ports of the call.
 * @returns {import('../task-request.mjs').ResumeCandidate | null} The candidate, or null.
 */
export const findCandidate = (stateRoot, workspace, sessionId, ports) =>
  resumeCandidate(rescueViews(stateRoot, workspace.key, ports), lineageOf(stateRoot, sessionId, ports), ports.inLineage);

const candidateText = (candidate) => {
  if (!candidate) return 'No resume candidate.\n';
  const availability = candidate.driver === 'idle' ? 'available' : 'not available (' + candidate.driver + ')';
  return `Resume candidate: job ${candidate.jobId}, newest job of its conversation ${candidate.predecessorId}, ${availability}.\n`;
};

/**
 * Creates the entry of `task-resume-candidate` over a set of ports.
 *
 * @param {CandidatePorts} ports - The ports of the call.
 * @returns {(options: Record<string, string | boolean>, env: Record<string, string | undefined>) => Promise<number>} The entry.
 */
export const runWith = (ports) => async (options, env) => {
  const json = Boolean(options.json);
  const opened = openForRead(options);
  if (!opened.ok) {
    return opened.error.missing ? report(json, { ok: true, available: false, candidate: null }, candidateText(null)) : fail(json, opened.error);
  }
  const candidate = findCandidate(opened.root, workspaceKey(ports.cwd()), sessionOf(options.session, env), ports);
  return report(json, { ok: true, available: candidate?.driver === 'idle', candidate }, candidateText(candidate));
};

/**
 * Runs `task-resume-candidate`: reports the resume candidate of the lineage and whether its conversation admits a follow-up.
 *
 * A follow-up needs a conversation without a driver and without an outstanding ticket. The
 * `--json` output is `{ok: true, available, candidate}`, where `candidate` is a `ResumeCandidate`
 * or null and `available` is true only for an idle conversation. Review, gate and seed jobs never
 * qualify. A state root that does not exist yet has no candidate.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {Promise<number>} The exit status.
 */
export const run = runWith(CANDIDATE_PORTS);
