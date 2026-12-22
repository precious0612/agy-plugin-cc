// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Handles the `status` subcommand with the view scan that the result and cancel handlers reuse: the overview of the session lineage, or one job with an optional wait slice. */

import { Buffer } from 'node:buffer';
import { closeSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { parseRawArguments } from '../args.mjs';
import { cancelTarget, checkReference, followUpLineages, jobView, selectJobs } from '../job-control.mjs';
import { checkedConversationId, followUpWindow, jobDetail, progressLines, statusModel, viewFactsOf, withTiming } from '../job-control-status.mjs';
import { observeJob, observeTicket } from '../job-reader.mjs';
import { WAIT_DEFAULTS, coercePollIntervalMs, coerceTimeoutMs, waitInSlice } from '../job-wait.mjs';
import { identity, pidAlive } from '../process.mjs';
import { startReaper } from '../reaper.mjs';
import { redact } from '../redact.mjs';
import { renderJobStatus, renderStatus, renderWaitNotice } from '../render-status.mjs';
import { canonicalSessionId, lineage, ownerRelation } from '../session-links.mjs';
import { readDefaults } from '../state-defaults.mjs';
import { readConfig, readGate, readNewestState } from '../state-gate.mjs';
import { listLeases } from '../state-leases.mjs';
import { listLive } from '../state-live.mjs';
import { readLinks, readStartRecords } from '../state-sessions.mjs';
import { listTickets } from '../state-tickets.mjs';
import { exists, listJobs, probeWritable } from '../state.mjs';
import { sameIdentity } from '../supervision.mjs';
import { workspaceKey } from '../workspace.mjs';
import { COMMON_VALUES, fail, nonce, openForRead, rawArgumentsOf, report, sessionOf, usageError } from './cli-contract.mjs';

/** The argv grammar of `status`; the two wait values take any present token, so their coercion sees every value. */
export const grammar = Object.freeze({
  values: { ...COMMON_VALUES, 'timeout-ms': 'text', 'poll-interval-ms': 'text' },
  flags: ['wait', 'all', 'json', 'inject'],
});

/** The grammar of the raw `/agy:status` arguments. */
export const rawGrammar = Object.freeze({ values: { 'timeout-ms': 'text', 'poll-interval-ms': 'text' }, flags: ['wait', 'all'], positionals: 1 });

/**
 * The `--json` output of `status`.
 *
 * Without a job id it holds `jobs`, `otherSessions` and `notices`; with a job id it holds `job` and,
 * after a wait, the wait fields. `waitTimedOut` and `timeoutMs` keep the meaning of the reference
 * plugin. Every string from agy, the repository or the request sits under `delegate`.
 *
 * @typedef {object} StatusPayload
 * @property {true} ok - Always true; an error uses the command-error form instead.
 * @property {object[]} [jobs] - The jobs and pending tickets of the overview, newest first, as plugin text and checked identifiers.
 * @property {import('../job-control-status.mjs').StatusModel['otherSessions']} [otherSessions] - The jobs of other sessions in this workspace.
 * @property {string[]} [notices] - The notices of the overview.
 * @property {object} [job] - The one job of a call with a job id.
 * @property {boolean} [waitTimedOut] - Whether the call spent the whole total wait while the job stayed active.
 * @property {number} [timeoutMs] - The total wait of the call.
 * @property {number} [waited] - The milliseconds that the call waited.
 * @property {number} [remainingMs] - The total wait that remains for the next call.
 * @property {number} [sliceMs] - The slice of the call.
 * @property {boolean} [sliceEnded] - Whether the call ended at its slice while wait time remained.
 * @property {{trust: 'untrusted'} & Record<string, unknown>} [delegate] - The delegate strings of the one job.
 */

/**
 * The calls into other packages that the status, result and cancel views make.
 *
 * Each entry wraps one provider in the shape the views use. Tests replace entries to drive paths
 * that fixture records alone cannot reach.
 *
 * @typedef {object} ViewProviders
 * @property {(root: string, sessionId: string | null) => import('../session-links.mjs').Lineage} lineage - Reads the session lineage of the call.
 * @property {(root: string, lineage: import('../session-links.mjs').Lineage) => 'none' | 'unlinked-clear' | 'no-hooks'} linkGap - Names the gap of the session line.
 * @property {(view: import('../job-control.mjs').JobView, lineage: import('../session-links.mjs').Lineage) => import('../job-control-status.mjs').ViewContext['relation']} relation - Names the owner relation of one job.
 * @property {(reference: string) => import('./cli-contract.mjs').CommandError | null} checkReference - Checks a job reference before any file access.
 * @property {(dir: string, id: string, options: {write: boolean, identityRead: boolean}, known?: Partial<import('../job-control.mjs').ReaderFacts>) => import('../job-reader.mjs').Observation} observe - Reads one job folder, with the reader facts that the call already holds, such as the identity answer.
 * @property {(pid: number) => Promise<import('../process.mjs').ProcessIdentity | null>} identity - Reads the current identity of a pid, or null when no such process exists.
 * @property {(views: object[], lineage: import('../session-links.mjs').Lineage, reference: string | null, purpose: import('../job-control.mjs').SelectionPurpose) => import('../job-control.mjs').Selection} select - Selects the jobs of a call.
 * @property {(views: object[], lineage: import('../session-links.mjs').Lineage, reference: string | null) => import('../job-control.mjs').Target} cancelTarget - Selects the target of a cancel.
 * @property {(views: object[]) => import('../job-control.mjs').ConversationRecord[]} followUps - Derives the conversation records.
 * @property {(root: string) => string[]} liveJobIds - Lists the job ids of the live index.
 * @property {(root: string, workspaceKey: string) => {state: 'pending' | 'consumed' | 'revoked', ticket: import('../state-tickets.mjs').Ticket}[]} tickets - Lists the tickets of the workspace.
 * @property {(entry: {state: string, ticket: import('../state-tickets.mjs').Ticket}) => import('../job-control.mjs').JobView} ticketView - Folds a ticket without a job folder into a view at the reader's clock, so a pending ticket past its expiry reads as expired.
 * @property {(root: string, workspaceKey: string, entry: {state: string, ticket: import('../state-tickets.mjs').Ticket}, write: boolean) => import('../job-reader.mjs').Observation} observeTicket - Observes a consumed ticket; past its launch bound it creates the launch_failed folder when the call may write, and reports the reap as pending otherwise.
 * @property {(root: string) => {used: number, budget: number} | null} runSlots - Reads the run leases and the run budget.
 * @property {(root: string, workspaceKey: string, lineage: import('../session-links.mjs').Lineage) => import('../job-control-status.mjs').StatusOptions['gate']} gate - Reads the gate line.
 * @property {(root: string, workspaceKey: string, jobId: string | null) => {started: boolean, requested: boolean}} startReaper - Starts the reaper of a workspace.
 * @property {(text: string, home: string | null) => string} mask - Masks one diagnostic text.
 */

const SCAN_FOLDERS = 100;
const SCAN_DEADLINE_MS = 600;
const IDENTITY_READS = 4;
const IDENTITY_AGE_MS = 15_000;
const REAPER_AGE_MS = 60_000;
const EVENTS_TAIL_BYTES = 16 * 1024;
const INJECT = Object.freeze({ inject: true });
const RELATIONS = Object.freeze({ this: 'this session', linked: 'linked session', other: 'other session', none: 'no session' });
const LOG_NAMES = new Set(['agy-log.txt', 'reap-agy-log.txt', 'stderr.log', 'events.ndjson', 'worker.log', 'probe-log.txt', 'probe-denied-log.txt', 'reap-probe-log.txt', 'reap-probe-denied-log.txt']);
const PENDING_NOTICE = 'The worker is gone; terminal record pending.';
const GATE_OFF = Object.freeze({ enabled: false, failurePolicy: null, newestStop: null, breaker: null });
// WHY: a ticket has no worker, no live entry and no lease, so only the clock of the reader decides its view.
const TICKET_READER = Object.freeze({ workerAlive: null, workerIdentity: 'unchecked', liveEntry: false, conversationLease: 'none' });
// WHY: a worker whose own identity read failed records this value as its start time and command, and no later read can match it.
const UNREAD_IDENTITY = 'unknown';

const linesOfLinks = (read) => (Array.isArray(read) ? read : (read?.links ?? []));

const newestStopOf = (root, key, sessionIds) =>
  sessionIds
    .map((id) => readNewestState(root, key, id).read.value?.lastDecision ?? null)
    .filter(Boolean)
    .map((decision) => ({ decision: decision.decision, at: Date.parse(decision.at) || 0, jobId: decision.jobId ?? null }))
    .toSorted((left, right) => right.at - left.at)[0] ?? null;

const breakerOf = (root, key, sessionId) => (sessionId ? (readNewestState(root, key, sessionId).read.value?.breaker?.state ?? null) : null);

/** The providers of the views, wired to the packages that own them. */
export const PROVIDERS = Object.freeze({
  lineage: (root, sessionId) => {
    const id = canonicalSessionId(sessionId);
    return id ? lineage(id, linesOfLinks(readLinks(root, id))) : { sessionId: null, predecessors: [] };
  },
  linkGap: (root, lineageOfCall) => {
    if (!lineageOfCall.sessionId) return 'none';
    const starts = readStartRecords(root, lineageOfCall.sessionId);
    if (starts.length === 0) return 'no-hooks';
    return starts[0].source === 'clear' && lineageOfCall.predecessors.length === 0 ? 'unlinked-clear' : 'none';
  },
  relation: (view, lineageOfCall) => RELATIONS[ownerRelation(view.id, view.sessionId, lineageOfCall)] ?? 'no session',
  checkReference: (reference) => checkReference(reference),
  observe: (dir, id, options, known) => observeJob(dir, id, options, known),
  identity: (pid) => identity(pid),
  select: (views, lineageOfCall, reference, purpose) => selectJobs(views, lineageOfCall, reference, purpose),
  cancelTarget: (views, lineageOfCall, reference) => cancelTarget(views, lineageOfCall, reference),
  followUps: (views) => followUpLineages(views),
  liveJobIds: (root) => listLive(root).entries.map((entry) => entry.jobId),
  tickets: (root, key) => listTickets(root, key),
  observeTicket: (root, key, entry, write) => observeTicket(join(root, 'workspaces', key), entry, { write }),
  ticketView: ({ state, ticket }) =>
    jobView(
      { id: ticket.jobId, request: { ...ticket.request, kind: 'task', sessionId: ticket.sessionId }, ticket: { record: ticket, status: state }, unreadable: [], reapAttempts: [] },
      { nowMs: Date.now(), ...TICKET_READER },
    ),
  runSlots: (root) => ({
    used: listLeases(root, null).filter((lease) => lease.resource.kind === 'run-slot').length,
    budget: readDefaults(root).values['max-parallel'].value,
  }),
  gate: (root, key, lineageOfCall) => {
    if (readGate(root, key).status !== 'valid') return GATE_OFF;
    const sessions = [lineageOfCall.sessionId, ...lineageOfCall.predecessors.map((pair) => pair.sessionId)].filter(Boolean);
    return {
      enabled: true,
      failurePolicy: readConfig(root, key).value?.failurePolicy ?? 'block',
      newestStop: newestStopOf(root, key, sessions),
      breaker: breakerOf(root, key, lineageOfCall.sessionId),
    };
  },
  startReaper: (root, key, jobId) => startReaper(root, key, jobId),
  mask: (text, home) => redact(text, home).text,
});

const idTimeMs = (id) => {
  const time = Number.parseInt(String(id).split('-')[1] ?? '', 36);
  return Number.isFinite(time) ? time : 0;
};

const newestEntryFirst = (left, right) => idTimeMs(right.id) - idTimeMs(left.id) || right.id.localeCompare(left.id);

const homeOf = (env) => env.HOME || env.USERPROFILE || homedir();

const shownPath = (path, home) => (home && path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path);

const logsOf = (dir, home) => {
  try {
    return readdirSync(dir)
      .filter((name) => LOG_NAMES.has(name))
      .sort()
      .map((name) => shownPath(join(dir, name), home));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

const parsedLines = (text) =>
  text.split('\n').flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });

const openOrNull = (path) => {
  try {
    return openSync(path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const eventsTail = (dir) => {
  const fd = openOrNull(join(dir, 'events.ndjson'));
  if (fd === null) return [];
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, EVENTS_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    // WHY: a tail read can start inside a line, so the first partial line is dropped.
    return parsedLines(size > length ? text.slice(text.indexOf('\n') + 1) : text);
  } finally {
    closeSync(fd);
  }
};

const endedMsOf = (view, records) => {
  if (!view.terminal) return null;
  return Date.parse(records.state?.completedAt ?? '') || Date.parse(records.result?.completedAt ?? '') || Date.parse(records.reap?.at ?? '') || null;
};

const survivorText = (entry) => `pid ${entry?.identity?.pid ?? 'unknown'} ${entry?.identity?.command ?? 'unknown'} (${entry?.origin ?? 'unverified'})`;

const maskRecords = (records, providers, home) => {
  const facts = records.result?.facts;
  if (!facts || (!facts.agyError && !facts.stderrTail)) return records;
  const masked = {
    ...facts,
    agyError: facts.agyError ? providers.mask(facts.agyError, home) : facts.agyError,
    stderrTail: facts.stderrTail ? providers.mask(facts.stderrTail, home) : facts.stderrTail,
  };
  return { ...records, result: { ...records.result, facts: masked } };
};

const followUpContext = (conversations, id, summaries) => {
  const record = conversations.find((conversation) => conversation.jobs.some((job) => job.jobId === id));
  if (!record) return { followUps: [], followUpsLeftOut: 0, followUpTotal: 0 };
  const upTo = record.jobs.slice(0, record.jobs.findIndex((job) => job.jobId === id) + 1);
  const jobs = upTo.map((job) => {
    const summary = summaries.get(job.jobId);
    return { id: job.jobId, kind: summary?.kind ?? 'unknown', state: summary?.state ?? 'unknown', pruned: Boolean(job.pruned) || !summary };
  });
  return { ...followUpWindow(jobs), followUpTotal: record.jobs.length };
};

/**
 * Builds the detailed view of one read job: its view facts, its job detail and the context of the call.
 *
 * A due `reap.json` that the reader could not write shows as the state `terminal record pending`
 * with its notice.
 *
 * @param {{id: string, dir: string | null, observation: import('../job-reader.mjs').Observation}} entry - The folder and the observation of the job.
 * @param {{lineage: import('../session-links.mjs').Lineage, conversations: import('../job-control.mjs').ConversationRecord[], summaries: Map<string, {kind: string, state: string}>}} scan - The lineage and the conversation facts of the call.
 * @param {{home: string | null}} call - The facts of the call.
 * @param {ViewProviders} providers - The providers of the views.
 * @returns {import('../job-control-status.mjs').DetailedView} The detailed view.
 */
export const detailEntry = (entry, scan, call, providers) => {
  const { observation, dir } = entry;
  const { view, records } = observation;
  const relation = providers.relation(view, scan.lineage);
  const pending = Boolean(observation.reapPending);
  return {
    ...view,
    state: pending ? 'terminal record pending' : view.state,
    facts: viewFactsOf(records.state),
    createdMs: Number.isFinite(records.createdMs) ? records.createdMs : idTimeMs(view.id),
    endedMs: endedMsOf(view, records),
    detail: jobDetail(view.kind, maskRecords(records, providers, call.home)),
    context: {
      relation,
      ownerShortId: relation === 'other session' && view.sessionId ? view.sessionId.slice(0, 8) : null,
      ...followUpContext(scan.conversations, view.id, scan.summaries),
      logs: dir ? logsOf(dir, call.home) : [],
      workspaceRoot: records.request?.workspaceRoot ?? records.request?.cwd ?? null,
      leaseHeldBy: view.conversationLease === 'held' ? view.id : null,
      survivors: (view.survivors ?? []).map(survivorText),
      progress: dir && !view.terminal ? progressLines(eventsTail(dir)) : [],
      notices: [...(view.notices ?? []), ...(pending ? [PENDING_NOTICE] : [])],
    },
  };
};

const readWithin = (entries, deadlineMs, read) => {
  // WHY: the bounded pass stops at its deadline, so this loop breaks out instead of mapping every folder.
  const done = [];
  for (const entry of entries) {
    if (Date.now() >= deadlineMs) break;
    done.push(read(entry));
  }
  return done;
};

const heartbeatAge = (entry, call) => {
  const beat = entry.observation.records.heartbeatMs;
  return !entry.observation.view.terminal && Number.isFinite(beat) ? call.startedMs - beat : null;
};

const isReadField = (value) => typeof value === 'string' && value !== '' && value !== UNREAD_IDENTITY;

const recordedIdentity = (records, pid) => {
  const worker = records.state?.worker;
  return worker?.pid === pid && isReadField(worker.startedAt) && isReadField(worker.command) ? { pid, startedAt: worker.startedAt, command: worker.command } : null;
};

/**
 * Reads the identity of the recorded worker of one job and compares it with the identity that the worker recorded.
 *
 * A pid that another process now holds reads as `other`, as does a pid without any process. A job
 * without a comparable record keeps its pid probe as `unchecked`, and so does a read that fails
 * while the pid probe still finds a process.
 *
 * @param {{observation: import('../job-reader.mjs').Observation}} entry - The read job.
 * @param {ViewProviders} providers - The providers of the views.
 * @returns {Promise<'same' | 'other' | 'unchecked'>} The identity answer of the reader facts.
 */
const identityAnswer = async (entry, providers) => {
  const pid = entry.observation.view.workerPid;
  const recorded = pid === null ? null : recordedIdentity(entry.observation.records, pid);
  if (!recorded) return 'unchecked';
  const current = await providers.identity(pid);
  if (current) return sameIdentity(current, recorded) ? 'same' : 'other';
  return pidAlive(pid) ? 'unchecked' : 'other';
};

const recheckIdentities = async (read, call, providers) => {
  if (process.platform === 'win32') return { read, notices: [] };
  const stale = read
    .filter((entry) => (heartbeatAge(entry, call) ?? 0) > IDENTITY_AGE_MS)
    .toSorted((left, right) => heartbeatAge(right, call) - heartbeatAge(left, call));
  const checked = stale.slice(0, IDENTITY_READS);
  const answers = new Map(await Promise.all(checked.map(async (entry) => [entry.id, await identityAnswer(entry, providers)])));
  const options = { write: call.write, identityRead: true };
  return {
    read: read.map((entry) =>
      answers.has(entry.id) ? { ...entry, observation: providers.observe(entry.dir, entry.id, options, { workerIdentity: answers.get(entry.id) }) } : entry,
    ),
    notices: stale.slice(IDENTITY_READS).map((entry) => `${entry.id}: Liveness not checked in this call.`),
  };
};

const startReapers = (root, call, read, providers) => {
  if (!call.write) return;
  const stale = read.filter((entry) => (heartbeatAge(entry, call) ?? 0) > REAPER_AGE_MS);
  const targets = [...read.filter((entry) => entry.observation.wroteReap), ...(stale.length > 0 && probeWritable(root).ok ? stale : [])];
  new Set(targets.map((entry) => entry.id)).forEach((id) => providers.startReaper(root, call.workspaceKey, id));
};

const jobDirOf = (root, call, id) => join(root, 'workspaces', call.workspaceKey, 'jobs', id);

/**
 * Observes one ticket that has no job folder in the listing: its ticket view, or the job folder that exists after the call.
 *
 * @param {string} root - The opened state root.
 * @param {{workspaceKey: string, write: boolean}} call - The facts of the call.
 * @param {{state: 'pending' | 'consumed' | 'revoked', ticket: import('../state-tickets.mjs').Ticket}} entry - The ticket and the name it holds.
 * @param {ViewProviders} providers - The providers of the views.
 * @returns {{id: string, dir: string | null, ticket: {state: string, ticket: import('../state-tickets.mjs').Ticket}, observation: import('../job-reader.mjs').Observation}} The entry of the view; `dir` is null while no job folder exists.
 */
const ticketObservation = (root, call, entry, providers) => {
  const id = entry.ticket.jobId;
  // WHY: a consumed ticket past its launch bound gets its launch_failed folder from a reader that may write, and shows the due reap to one that may not.
  const observed = entry.state === 'consumed' ? providers.observeTicket(root, call.workspaceKey, entry, call.write) : null;
  if (observed && observed.view.source !== 'ticket') return { id, dir: jobDirOf(root, call, id), ticket: entry, observation: observed };
  return {
    id,
    dir: null,
    ticket: entry,
    observation: { view: providers.ticketView(entry), records: { request: entry.ticket.request, createdMs: Date.parse(entry.ticket.mintedAt) }, reapPending: Boolean(observed?.reapPending) },
  };
};

const ticketEntries = (root, call, folders, providers) =>
  providers
    .tickets(root, call.workspaceKey)
    .filter(({ state, ticket }) => state === 'pending' || (state === 'consumed' && !folders.has(ticket.jobId)))
    .map((entry) => ticketObservation(root, call, entry, providers));

/**
 * Builds the reader of a wait on a ticket: the ticket under its current name until the launcher creates the job folder, then that folder.
 *
 * A ticket that the listing no longer names keeps the name that the scan read.
 *
 * @param {string} root - The opened state root.
 * @param {{workspaceKey: string, write: boolean}} call - The facts of the call.
 * @param {{state: string, ticket: import('../state-tickets.mjs').Ticket}} scanned - The ticket as the scan read it.
 * @param {ViewProviders} providers - The providers of the views.
 * @returns {(dir: string, id: string, options: {write: boolean, identityRead: boolean}) => import('../job-reader.mjs').Observation} The reader of each poll.
 */
const ticketReader = (root, call, scanned, providers) => (dir, id, options) => {
  if (exists(dir)) return providers.observe(dir, id, options);
  const current = providers.tickets(root, call.workspaceKey).find(({ ticket }) => ticket.jobId === id) ?? scanned;
  return ticketObservation(root, call, current, providers).observation;
};

/**
 * The views of one workspace that a status, result or cancel call read, with the lineage of the call.
 *
 * @typedef {object} ViewScan
 * @property {import('../session-links.mjs').Lineage} lineage - The session lineage of the call.
 * @property {import('../job-control-status.mjs').DetailedView[]} views - The detailed views of the jobs and tickets that the scan read.
 * @property {import('../job-control.mjs').ConversationRecord[]} conversations - The conversation records of the read views.
 * @property {Map<string, {kind: string, state: string}>} summaries - The kind label and the state of each read view, for follow-up lineage lines.
 * @property {Map<string, {id: string, dir: string | null, ticket?: {state: string, ticket: import('../state-tickets.mjs').Ticket}, observation: import('../job-reader.mjs').Observation}>} entries - The folder and the observation of each read view, and the ticket of a view that a ticket yields.
 * @property {string[]} notices - The notices of the scan.
 */

/**
 * The facts that determine which workspace job views a call reads and how it reads them.
 *
 * @typedef {object} ViewCall
 * @property {string | null} sessionId - The session of the call.
 * @property {string} workspaceKey - The workspace of the call.
 * @property {boolean} write - Whether the readers may write `reap.json`.
 * @property {number} startedMs - The start of the handler in epoch milliseconds.
 * @property {string | null} home - The home folder used to shorten paths and mask text.
 * @property {string | null} reference - The checked job reference, or null without one.
 * @property {boolean} everyLive - Whether this is a cancel call without a reference.
 */

/**
 * Reads the job views of one workspace, with the context that every view of the call needs.
 *
 * The scan first reads all listed folders that match the checked reference, or all listed folders
 * with a live entry for a cancel without a reference. It then reads the remaining folders among
 * the newest 100 and the older folders with live entries, stopping at 600 ms from the start of
 * the handler. The time bound notice counts only this second pass. Folder views are newest first by
 * the time part of their ids, followed by the ticket entries. On POSIX the scan reads the identity
 * of the workers of the 4 jobs with the oldest heartbeats older than 15 s and folds the answer into
 * their views, so a pid that another process now holds reads as a lost worker. A writing scan
 * starts the reaper for each `reap.json` it wrote and, once the root accepts a write, for each
 * heartbeat older than 60 s; a reading scan writes nothing and starts no reaper.
 *
 * @param {string} root - The opened state root.
 * @param {ViewCall} call - The facts of the call.
 * @param {ViewProviders} providers - The providers of the views.
 * @returns {Promise<ViewScan>} The scan.
 * @throws {Error} When a state read or provider fails unexpectedly.
 */
export const readViews = async (root, call, providers) => {
  const lineageOfCall = providers.lineage(root, call.sessionId);
  const listed = listJobs(root, { workspaceKey: call.workspaceKey }).toSorted(newestEntryFirst);
  const live = new Set(providers.liveJobIds(root));
  const isRequired = ({ id }) => (call.reference !== null && id.startsWith(call.reference)) || (call.everyLive && live.has(id));
  const required = listed.filter(isRequired);
  const chosen = listed.filter((entry, index) => (index < SCAN_FOLDERS || live.has(entry.id)) && !isRequired(entry));
  const options = { write: call.write, identityRead: false };
  const observe = (entry) => ({ ...entry, observation: providers.observe(entry.dir, entry.id, options) });
  const requiredRead = required.map(observe);
  const boundedRead = readWithin(chosen, call.startedMs + SCAN_DEADLINE_MS, observe);
  const read = [...requiredRead, ...boundedRead].toSorted(newestEntryFirst);
  const identities = await recheckIdentities(read, call, providers);
  const entries = [...identities.read, ...ticketEntries(root, call, new Set(listed.map((entry) => entry.id)), providers)];
  const details = entries.map((entry) => jobDetail(entry.observation.view.kind, entry.observation.records));
  const partial = {
    lineage: lineageOfCall,
    conversations: providers.followUps(entries.map((entry) => entry.observation.view)),
    summaries: new Map(entries.map((entry, at) => [entry.id, { kind: details[at].kindLabel, state: entry.observation.view.state }])),
    entries: new Map(entries.map((entry) => [entry.id, entry])),
  };
  startReapers(root, call, identities.read, providers);
  return {
    ...partial,
    views: entries.map((entry) => detailEntry(entry, partial, call, providers)),
    notices: [...(boundedRead.length < chosen.length ? [`Status read ${boundedRead.length} of ${chosen.length} job folders within its time bound.`] : []), ...identities.notices],
  };
};

/**
 * Builds the facts of one view call from its options, environment and checked reference.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {number} startedMs - The start of the handler in epoch milliseconds.
 * @param {boolean} write - Whether the readers of the call may write `reap.json`.
 * @param {string | null} reference - The checked job reference, or null without one.
 * @param {boolean} [everyLive] - True for a cancel without a reference.
 * @returns {ViewCall} The facts of the call.
 * @throws {Error} When the working directory cannot be resolved.
 */
export const callOf = (options, env, startedMs, write, reference, everyLive = false) => ({
  sessionId: sessionOf(options.session, env),
  workspaceKey: workspaceKey(process.cwd()).key,
  write,
  startedMs,
  home: homeOf(env),
  reference,
  everyLive,
});

/**
 * Builds the scan of a call whose state root does not exist yet.
 *
 * @param {{sessionId: string | null}} call - The facts of the call.
 * @returns {ViewScan} A scan without views.
 */
export const emptyScan = (call) => ({
  lineage: { sessionId: canonicalSessionId(call.sessionId), predecessors: [] },
  views: [],
  conversations: [],
  summaries: new Map(),
  entries: new Map(),
  notices: [],
});

/**
 * Projects one detailed view onto the plugin text and checked identifiers of the `--json` output.
 *
 * @param {import('../job-control-status.mjs').DetailedView} view - The view.
 * @returns {object} The job fields of the payload.
 */
export const jobJson = (view) => ({
  id: view.id,
  kind: view.kind,
  kindLabel: view.detail?.kindLabel ?? view.kind,
  commandMode: view.detail?.commandMode ?? null,
  sessionId: view.sessionId,
  owner: view.context?.relation ?? null,
  state: view.state,
  phase: view.phase,
  terminal: view.terminal,
  failureClass: view.failureClass,
  qualifications: view.qualifications ?? [],
  cancelRequested: Boolean(view.cancelRequested),
  conversationId: checkedConversationId(view.conversationId),
  createdAt: view.createdAt,
  source: view.source,
});

const delegateJson = (view) => ({
  trust: 'untrusted',
  request: view.detail.requestText,
  target: view.detail.target,
  run: view.detail.run,
  workspaceRoot: view.context.workspaceRoot,
});

/**
 * Adds plugin notices of the call to the context of one view.
 *
 * @param {import('../job-control-status.mjs').DetailedView} view - The view.
 * @param {string[]} notices - The notices to put first.
 * @returns {import('../job-control-status.mjs').DetailedView} The view with the notices.
 */
export const withNotices = (view, notices) => (notices.length === 0 ? view : { ...view, context: { ...view.context, notices: [...notices, ...view.context.notices] } });

const statusRequest = (options, parsed) => {
  const flags = parsed.options;
  return {
    reference: parsed.positionals[0] ?? null,
    wait: Boolean(options.wait || flags.wait),
    all: Boolean(options.all || flags.all),
    timeoutMs: coerceTimeoutMs(options['timeout-ms'] ?? flags['timeout-ms'], WAIT_DEFAULTS.timeoutMs),
    pollMs: coercePollIntervalMs(options['poll-interval-ms'] ?? flags['poll-interval-ms'], WAIT_DEFAULTS.pollMs),
  };
};

const overviewOf = (root, call, scan, all, providers) =>
  statusModel(
    scan.views,
    scan.lineage,
    {
      all,
      sessionId: scan.lineage.sessionId,
      linkGap: root ? providers.linkGap(root, scan.lineage) : 'none',
      gate: root ? providers.gate(root, call.workspaceKey, scan.lineage) : GATE_OFF,
      runSlots: root ? providers.runSlots(root) : null,
      readNotices: scan.notices,
    },
    Date.now(),
  );

const overviewPayload = (model) => ({
  ok: true,
  jobs: [...model.active, ...(model.latestFinished ? [model.latestFinished] : []), ...model.recent]
    .toSorted((left, right) => (right.createdMs ?? 0) - (left.createdMs ?? 0))
    .map(jobJson),
  otherSessions: model.otherSessions,
  notices: model.notices,
});

const waitPayload = (view, slice) => ({
  waitTimedOut: !view.terminal && slice.totalSpent,
  timeoutMs: slice.timeoutMs,
  waited: slice.waited,
  remainingMs: slice.remainingMs,
  sliceMs: slice.sliceMs,
  sliceEnded: !view.terminal && slice.sliceEnded,
});

const reportJob = async (json, root, call, scan, request, env, providers) => {
  const selection = providers.select(scan.views, scan.lineage, request.reference, 'status');
  if (!selection.ok) return fail(json, selection.error);
  const selected = withNotices(selection.jobs[0], selection.notices);
  const entry = scan.entries.get(selected.id);
  if (!request.wait || !(entry?.dir || entry?.ticket)) {
    const view = withTiming(selected, Date.now());
    return report(json, { ok: true, job: jobJson(view), delegate: delegateJson(view) }, renderJobStatus(view, nonce()));
  }
  const dir = entry.dir ?? jobDirOf(root, call, entry.id);
  // WHY: a ticket has no job folder yet, so its wait polls the ticket, holds the slice while the ticket stays pending, and follows the folder once the launcher creates it.
  const observe = entry.dir ? providers.observe : ticketReader(root, call, entry.ticket, providers);
  const wait = { timeoutMs: request.timeoutMs, pollMs: request.pollMs, write: call.write, observe };
  const waited = await waitInSlice(dir, selected.id, wait, env, (line) => process.stderr.write(line));
  const waitedEntry = { ...entry, dir: waited.observation.view.source === 'ticket' ? null : dir, observation: waited.observation };
  const view = withTiming(withNotices(detailEntry(waitedEntry, scan, call, providers), selection.notices), Date.now());
  const payload = { ok: true, job: jobJson(view), ...waitPayload(view, waited.slice), delegate: delegateJson(view) };
  return report(json, payload, `${renderJobStatus(view, nonce())}${renderWaitNotice(view, waited.slice, request.pollMs)}`);
};

/**
 * Runs `status --inject`: the overview of the lineage for the argument-free `!` line of the command body.
 *
 * The inject form only reads: it writes no `reap.json`, starts no reaper and never waits. It
 * exits 0 on every path and prints each error as text, because a non-zero exit of a `!` line aborts
 * the whole command. Any job id, `--args`, `--args-file`, `--all` or wait value prints a usage text.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {ViewProviders} [providers] - The providers of the views.
 * @returns {Promise<number>} The exit status 0.
 */
export const runInject = async (options, env, providers = PROVIDERS) => {
  try {
    const extra = ['args', 'args-file', 'timeout-ms', 'poll-interval-ms'].some((name) => options[name] !== undefined) || options.wait || options.all;
    if (extra) return fail(false, usageError('status --inject takes no arguments, no job id and no --wait.'), INJECT);
    const call = callOf(options, env, Date.now(), false, null);
    const opened = openForRead(options);
    if (!opened.ok && !opened.error.missing) return fail(false, opened.error, INJECT);
    const root = opened.ok ? opened.root : null;
    const scan = root ? await readViews(root, call, providers) : emptyScan(call);
    return report(false, null, renderStatus(overviewOf(root, call, scan, false, providers), nonce()));
  } catch (error) {
    return fail(false, { type: 'internal_error', message: String(error?.message ?? error) }, INJECT);
  }
};

/**
 * Runs `status`: lists the jobs of the session lineage, or shows one job and waits one slice when asked.
 *
 * The overview uses the bounded scan. A checked reference can reach any matching folder in the workspace.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {ViewProviders} [providers] - The providers of the views.
 * @returns {Promise<number>} The exit status.
 * @throws {Error} When the state scan or a provider fails unexpectedly.
 */
export const run = async (options, env, providers = PROVIDERS) => {
  if (options.inject) return runInject(options, env, providers);
  const json = Boolean(options.json);
  const startedMs = Date.now();
  const raw = rawArgumentsOf(options, env);
  if (raw.error) return fail(json, raw.error);
  const parsed = parseRawArguments(raw.text, rawGrammar);
  if (!parsed.ok) return fail(json, parsed.error);
  const request = statusRequest(options, parsed.value);
  if (request.wait && !request.reference) return fail(json, usageError('`status --wait` requires a job id.'));
  const referenceError = request.reference ? providers.checkReference(request.reference) : null;
  if (referenceError) return fail(json, referenceError);
  const opened = openForRead(options);
  if (!opened.ok && !opened.error.missing) return fail(json, opened.error);
  if (!opened.ok && request.reference) return fail(json, usageError(`No job ${request.reference} exists.`));
  const call = callOf(options, env, startedMs, true, request.reference);
  const root = opened.ok ? opened.root : null;
  const scan = root ? await readViews(root, call, providers) : emptyScan(call);
  if (request.reference) return reportJob(json, root, call, scan, request, env, providers);
  const model = overviewOf(root, call, scan, request.all, providers);
  return report(json, overviewPayload(model), renderStatus(model, nonce()));
};
