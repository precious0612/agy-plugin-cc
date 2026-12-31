// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Derives job views, and the decisions that rest on them, from job-folder records, without effects. */

import { inLineage } from './session-links.mjs';

/** The job states after which no writer changes the outcome. */
export const TERMINAL_STATES = new Set(['completed', 'degraded', 'partial', 'failed', 'cancelled']);

/** The milliseconds after creation within which a job without a worker record still counts as launching. */
export const LAUNCH_BOUND_MS = 30_000;

const REFERENCE = /^[a-z0-9-]{1,64}$/;
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3})\d*)?Z$/;

/**
 * The request of a job, `workspaces/<key>/jobs/<job id>/request.json`; each kind adds its own fields to this base.
 *
 * The creator of the job folder writes it once: the launcher, or the reader, reaper or cancel handler
 * that creates the folder of a consumed launch ticket. The owning session id never changes.
 *
 * @typedef {object} JobRequest
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} jobId - The job id, `<prefix>-<time>-<random>`.
 * @property {string} kind - The job kind: review, task, gate or seed.
 * @property {string | null} sessionId - The owning session id, a lowercase UUID; null when the launch had no session id.
 * @property {string} workspaceKey - The workspace key.
 * @property {string} workspaceRoot - The canonical workspace root.
 * @property {object} flags - The validated flags.
 * @property {string} rawArguments - The raw free text of the command.
 * @property {string | null} model - The requested model, or null for the agy default.
 * @property {string | null} effort - The requested effort, or null for the agy default.
 * @property {boolean} write - Whether the job may write the workspace.
 * @property {object | null} resume - The resume target of the run, or null.
 * @property {boolean} wait - Whether the launch waits for the result.
 * @property {string} profile - The permission profile name.
 * @property {string} createdAt - The creation time, ISO 8601.
 * @property {string} [ticketId] - The launch ticket that authorized the job.
 * @property {string} [mintedAt] - The minting time of that ticket.
 * @property {{predecessorId: string, conversationId: string, cwd: string, agyVersion: string | null} | null} [followUp] - The predecessor of a follow-up, or null for a fresh job.
 */

/**
 * The state of a job, `workspaces/<key>/jobs/<job id>/state.json`; the view facts that the worker adds are typed by `import('./job-control-status.mjs').ViewFacts`.
 *
 * The launcher writes the queued state before the spawn. The worker alone replaces it afterwards.
 *
 * @typedef {object} JobState
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} jobId - The job id.
 * @property {string} kind - The job kind.
 * @property {string | null} sessionId - The owning session id.
 * @property {string} workspaceKey - The workspace key.
 * @property {string} state - The job state: queued, running or a terminal state.
 * @property {string} phase - The worker phase, such as `waiting-for-slot`, `starting`, `stopping` or `done`.
 * @property {string} createdAt - The creation time, ISO 8601.
 * @property {string} updatedAt - The time of the last replace, ISO 8601.
 * @property {{pid: number, pgid: number | null, startedAt: string}} [worker] - The identity of the worker process.
 * @property {string} [transport] - The transport of the run.
 * @property {{pid: number, pgid: number | null, path: string, version: string, identity: object, startedAt: string}} [agy] - The main agy process of the run.
 * @property {string | null} [conversationId] - The conversation id from the init event.
 * @property {string | null} [initPermissionMode] - The permission mode that the init event reported.
 * @property {string | null} [failureClass] - The failure class of a terminal state.
 * @property {string} [completedAt] - The time of the terminal state.
 * @property {object | null} [drain] - The drain summary of the run.
 * @property {string} [cancelAcknowledgedAt] - The time at which the worker acknowledged `cancel.json`.
 */

/**
 * The launch record of a job, `workspaces/<key>/jobs/<job id>/launch.json`, which the launcher writes once after the spawn.
 *
 * @typedef {object} LaunchRecord
 * @property {number} schemaVersion - The schema version of the record.
 * @property {number} workerPid - The pid of the spawned worker.
 * @property {string} spawnedAt - The spawn time, ISO 8601.
 * @property {string} ackDeadline - The time by which the worker must record its running state, ISO 8601.
 */

/**
 * The terminal record of a reaped job, `workspaces/<key>/jobs/<job id>/reap.json`.
 *
 * The first reader, cancel handler or reaper writes it through an exclusive create, and only while
 * the job has no terminal `state.json` and no readable `result.json`.
 *
 * @typedef {object} ReapRecord
 * @property {number} schemaVersion - The schema version of the record.
 * @property {'failed' | 'cancelled'} state - The terminal state.
 * @property {string | null} failureClass - `result_unreadable` when `result.json` stays unreadable,
 *   `worker_lost`, `launch_failed` or `worker_unresponsive` for other failures, or null for a cancelled job.
 * @property {string} at - The write time, ISO 8601.
 * @property {object} evidence - The facts that the writer acted on, such as the worker pid and its liveness.
 */

/**
 * The cancel request of a job, `workspaces/<key>/jobs/<job id>/cancel.json`, which the cancel handler creates once.
 *
 * It holds the request only. The stop owner reports the signals in `drain.json` or `reap-drain.json`.
 *
 * @typedef {object} CancelRecord
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} requestedAt - The request time, ISO 8601.
 * @property {string | null} requestedBy - The requesting session id, or null without one.
 */

/**
 * The result of a job, `workspaces/<key>/jobs/<job id>/result.json`; each kind adds its payload keys to this base.
 *
 * INVARIANT: the worker creates this record once, before writing the final `state.json`.
 * WHY: a readable outcome establishes completion even if the worker exits before the terminal state.
 *
 * @typedef {object} ResultRecord
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} jobId - The job id.
 * @property {string} kind - The job kind.
 * @property {import('./outcome.mjs').Outcome} outcome - The classified outcome.
 * @property {import('./outcome.mjs').Notice[]} [notices] - The notices of the classification.
 * @property {string} [slot] - The rule slot that decided.
 * @property {object | null} renderInput - The values that a later rendering needs.
 * @property {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run, or null when no agy process started.
 * @property {string} rendered - The text that the worker rendered.
 * @property {string} completedAt - The write time, ISO 8601.
 * @property {number} [folderBytes] - The size of the job folder at the terminal state, for the size bound of the prune.
 * @property {{maxChars: number, droppedFields?: string[], renderedWhole?: boolean}} [truncated] - The text cap, any omitted fields and whether the rendered answer stayed whole. A missing `renderedWhole` counts as not whole.
 */

/**
 * The records of one job folder, as a reader found them.
 *
 * @typedef {object} JobRecords
 * @property {string} id - The job id.
 * @property {JobRequest | undefined} request - The content of `request.json`.
 * @property {JobState | undefined} state - The content of `state.json`.
 * @property {LaunchRecord | undefined} launch - The content of `launch.json`.
 * @property {ResultRecord | undefined} result - The content of `result.json`.
 * @property {ReapRecord | undefined} reap - The content of `reap.json`.
 * @property {CancelRecord | undefined} cancel - The content of `cancel.json`.
 * @property {string[]} unreadable - Names of the files that failed checks among state.json, launch.json and result.json.
 * @property {number} createdMs - The request creation time or folder modification time in milliseconds.
 */

/**
 * Every file of one job folder, or the launch ticket of an id without a folder, as a bounded reader found them.
 *
 * @typedef {object} JobFiles
 * @property {string} id - The job id.
 * @property {JobRequest | undefined} request - The content of `request.json`.
 * @property {JobState | undefined} state - The content of `state.json`.
 * @property {LaunchRecord | undefined} launch - The content of `launch.json`.
 * @property {ResultRecord | undefined} result - The content of `result.json`.
 * @property {ReapRecord | undefined} reap - The content of `reap.json`.
 * @property {CancelRecord | undefined} cancel - The content of `cancel.json`.
 * @property {import('./state-containment.mjs').DrainRecord | undefined} drain - The content of `drain.json`, the signal report of the worker.
 * @property {import('./state-containment.mjs').DrainRecord | undefined} reapDrain - The content of `reap-drain.json`, the signal report of the reaper.
 * @property {import('./state-containment.mjs').ReapAttempt[]} reapAttempts - Every `reap-attempt-<n>.json`, oldest first.
 * @property {number | null} heartbeatMs - The modification time of `heartbeat` in epoch milliseconds, or null without the file.
 * @property {number} createdMs - The creation time in epoch milliseconds.
 * @property {string[]} unreadable - The files that the listing names but that failed to open or parse after one retry.
 * @property {{record: import('./state-tickets.mjs').Ticket, status: 'pending' | 'consumed' | 'revoked'} | null} ticket - The launch ticket of an id without a job folder, else null.
 */

/**
 * The facts of a reader that the job view folds beside the files.
 *
 * @typedef {object} ReaderFacts
 * @property {number} nowMs - The clock of the reader in epoch milliseconds.
 * @property {boolean | null} workerAlive - The pid probe of the recorded worker; null when no pid is recorded.
 * @property {'same' | 'other' | 'unchecked'} workerIdentity - The identity read of the recorded worker; unchecked off POSIX and beyond the identity reads of a call.
 * @property {boolean} liveEntry - Whether `live/<job id>.json` exists.
 * @property {'none' | 'live' | 'held'} conversationLease - The conversation lease of the job: none, held by a live holder, or kept for a surviving agy process.
 */

/**
 * The folded view of one job.
 *
 * The optional fields carry the cancel display, the reader notices, the survivors and the follow-up
 * facts. A view without them reads as no cancel request, no notice, no survivor and a fresh job.
 *
 * @typedef {object} JobView
 * @property {string} id - The job id.
 * @property {string} kind - The job kind.
 * @property {string | null} sessionId - The owning session id.
 * @property {string} state - The job state.
 * @property {string | null} phase - The phase of a running job.
 * @property {boolean} terminal - Whether the state is terminal.
 * @property {string | null} failureClass - The failure class of a failed job.
 * @property {string | null} conversationId - The agy conversation id.
 * @property {string | null} createdAt - The creation time.
 * @property {number | null} workerPid - The recorded worker pid.
 * @property {'reap' | 'state' | 'result' | 'queued' | 'ticket'} source - The record that decided the state.
 * @property {string | null} [workspaceKey] - The workspace key of the job.
 * @property {boolean} [reapPending] - Whether the reader found an end that could not be recorded.
 * @property {boolean} [cancelRequested] - Whether `cancel.json` exists.
 * @property {string | null} [recordedState] - The state that `state.json` records, before the cancel display rule.
 * @property {string[]} [qualifications] - The safety classes that the outcome keeps beside a cancelled state.
 * @property {import('./state-containment.mjs').LedgerEntry[]} [survivors] - The survivors and the unverified entries that `reap-drain.json` lists; the reaper signals none of the unverified ones.
 * @property {string[]} [notices] - Plugin-text notices of the reader, such as an unreadable record or a reaper kill after `result.json`.
 * @property {{jobId: string, conversationId: string | null} | null} [followUp] - The predecessor of a follow-up job.
 * @property {'none' | 'live' | 'held'} [conversationLease] - The conversation lease of the job.
 * @property {string | null} [agyVersion] - The agy version of the run.
 * @property {string | null} [expiresAt] - The expiry of a pending launch ticket.
 * @property {number} [createdMs] - The creation time in epoch milliseconds, which orders views without date parsing.
 */

/**
 * The purpose of a selection, which sets its default choice and its reach for references.
 *
 * @typedef {'status' | 'result' | 'cancel'} SelectionPurpose
 */

/**
 * The jobs that one call selects, or the error that ends the call.
 *
 * @typedef {{ok: true, jobs: JobView[], others: JobView[], notices: string[]} | {ok: false, error: import('./handlers/cli-contract.mjs').CommandError}} Selection
 */

/**
 * The one job or ticket that a cancel acts on, or the error that ends the call.
 *
 * @typedef {{ok: true, view: JobView, notices: string[]} | {ok: false, error: import('./handlers/cli-contract.mjs').CommandError}} Target
 */

/**
 * The plugin's record of one agy conversation, derived from the job folders of a workspace on every read.
 *
 * @typedef {object} ConversationRecord
 * @property {string} conversationId - The conversation id.
 * @property {string} creatingJobId - The job of the conversation without a predecessor.
 * @property {string} creatingKind - The kind of that job.
 * @property {{jobId: string, pruned: boolean}[]} jobs - The follow-up lineage, oldest first; a predecessor whose folder is gone counts as pruned.
 * @property {'driven' | 'held' | 'ticketed' | 'idle'} driver - The driver state of the conversation.
 * @property {(string | null)[]} agyVersions - The agy version of each job, in lineage order.
 */

// WHY: the pure core may not use the clock or the date parser, so it reads the UTC timestamps that the plugin writes with civil-date arithmetic.
const daysFromCivil = (year, month, day) => {
  const shifted = month <= 2 ? year - 1 : year;
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear = Math.floor((153 * ((month + 9) % 12) + 2) / 5) + day - 1;
  return era * 146_097 + yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear - 719_468;
};

/**
 * Reads a UTC timestamp in the ISO 8601 form `YYYY-MM-DDTHH:MM:SS[.fff]Z` as epoch milliseconds.
 *
 * @param {unknown} text - The timestamp.
 * @returns {number | null} The epoch milliseconds, or null for any other form.
 */
export const isoToMs = (text) => {
  const match = typeof text === 'string' ? ISO_UTC.exec(text) : null;
  if (!match) return null;
  const [year, month, day, hours, minutes, seconds] = match.slice(1, 7).map(Number);
  const millis = Number((match[7] ?? '0').padEnd(3, '0'));
  return ((daysFromCivil(year, month, day) * 24 + hours) * 60 + minutes) * 60_000 + seconds * 1000 + millis;
};

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const isFinal = (state) => isRecord(state) && TERMINAL_STATES.has(state.state);

const usage = (message) => ({ type: 'usage_error', message });

const shortId = (sessionId) => String(sessionId).slice(0, 8);

// WHY: a reaper kill after result.json keeps the outcome, so the view names it as a notice instead of a state.
const KILL_NOTICE = 'worker_unresponsive: the reaper ended a wedged worker after its result was written.';

const readerNotices = (unreadable, result, reapAttempts) => [
  ...unreadable.map((file) => `record unreadable: ${file}`),
  ...(result && reapAttempts.some((attempt) => attempt?.failureClass === 'worker_unresponsive') ? [KILL_NOTICE] : []),
];

const listOf = (value) => (Array.isArray(value) ? value : []);

const survivorsOf = (reapDrain) => (isRecord(reapDrain) ? [...listOf(reapDrain.survivors), ...listOf(reapDrain.unverified)] : []);

// WHY: the rescue request names its predecessor `predecessorId`; the view keeps the job id of that predecessor as `jobId`.
const followUpOf = (request) =>
  isRecord(request?.followUp) && typeof request.followUp.predecessorId === 'string'
    ? { jobId: request.followUp.predecessorId, conversationId: request.followUp.conversationId ?? null }
    : null;

const ticketState = (status, expiresAt, nowMs) => {
  if (status === 'consumed') return { state: 'launching', terminal: false };
  if (status === 'revoked') return { state: 'cancelled', terminal: true };
  return (isoToMs(expiresAt) ?? 0) <= nowMs ? { state: 'expired', terminal: true } : { state: 'awaiting-launch', terminal: false };
};

const ticketView = ({ record, status }, files, facts) => {
  const { state, terminal } = ticketState(status, record.expiresAt, facts?.nowMs ?? 0);
  return {
    id: files.id,
    kind: record.request?.kind ?? 'task',
    sessionId: record.sessionId ?? null,
    state,
    phase: null,
    terminal,
    failureClass: null,
    conversationId: record.followUp?.conversationId ?? null,
    createdAt: record.mintedAt ?? null,
    workerPid: null,
    source: 'ticket',
    workspaceKey: record.workspaceKey ?? null,
    cancelRequested: status === 'revoked',
    recordedState: null,
    qualifications: [],
    survivors: [],
    notices: [],
    followUp: followUpOf(record),
    conversationLease: facts?.conversationLease ?? 'none',
    agyVersion: null,
    expiresAt: record.expiresAt ?? null,
    createdMs: files.createdMs ?? isoToMs(record.mintedAt) ?? 0,
  };
};

// WHY: a terminal state.json comes first, so a worker that wins the race with a reader keeps its classified outcome; reap.json beside result.json still wins.
const evidenceOf = ({ state, reap, result }) => {
  if (isFinal(state)) return { state: state.state, failureClass: state.failureClass ?? null, source: 'state' };
  if (isRecord(reap)) return { state: reap.state, failureClass: reap.failureClass ?? null, source: 'reap' };
  if (isRecord(result)) return { state: result.outcome.state, failureClass: result.outcome.failureClass ?? null, source: 'result' };
  return null;
};

const openState = (state, cancel) =>
  isRecord(cancel)
    ? { state: 'cancelled', phase: 'stopping', source: 'queued' }
    : { state: state?.state ?? 'queued', phase: state?.phase ?? null, source: 'queued' };

/**
 * Folds the files of a job folder, or the launch ticket of an id without a folder, into one view.
 *
 * A job is terminal when `state.json` is terminal, when `reap.json` exists or when `result.json`
 * has a readable outcome. The view takes the outcome from the first of these records, in that order. Without
 * terminal evidence, `cancel.json` shows the job as cancelled in the phase `stopping` at once, and
 * the view keeps the recorded state for the reap decision.
 * WHY: each name in `unreadable` adds a notice. `readJobRecords` reports only `state.json`,
 * `launch.json` and `result.json` there. Other unreadable records read as absent.
 *
 * @param {JobFiles | JobRecords} files - The files of the job folder.
 * @param {ReaderFacts} [facts] - The facts of the reader; without them, a ticket never expires and the lease reads as none.
 * @returns {JobView} The job view.
 */
export const jobView = (files, facts) => {
  if (files.ticket) return ticketView(files.ticket, files, facts);
  const { id, request, state, launch, result, reap, cancel } = files;
  const evidence = evidenceOf(files);
  const open = evidence ? null : openState(state, cancel);
  return {
    id,
    kind: request?.kind ?? state?.kind ?? 'unknown',
    sessionId: request?.sessionId ?? state?.sessionId ?? null,
    state: evidence?.state ?? open.state,
    phase: evidence ? state?.phase ?? null : open.phase,
    terminal: Boolean(evidence),
    failureClass: evidence?.failureClass ?? null,
    conversationId: state?.conversationId ?? result?.facts?.conversationId ?? null,
    createdAt: request?.createdAt ?? state?.createdAt ?? null,
    workerPid: launch?.workerPid ?? state?.worker?.pid ?? null,
    source: evidence?.source ?? open.source,
    workspaceKey: request?.workspaceKey ?? state?.workspaceKey ?? null,
    cancelRequested: isRecord(cancel),
    recordedState: state?.state ?? null,
    qualifications: Array.isArray(result?.outcome?.qualifications) ? result.outcome.qualifications : [],
    survivors: survivorsOf(files.reapDrain),
    notices: readerNotices(files.unreadable ?? [], result, files.reapAttempts ?? []),
    followUp: followUpOf(request),
    conversationLease: facts?.conversationLease ?? 'none',
    agyVersion: state?.agy?.version ?? result?.facts?.agyVersion ?? null,
    expiresAt: null,
    createdMs: files.createdMs ?? 0,
  };
};

/**
 * Decides whether a reader must write `reap.json` for a job that no live worker serves.
 *
 * The decision reads the recorded state and the cancel request, never the cancel display, so a
 * cancelled display never turns into `launch_failed`. A job with terminal evidence, `result.json`
 * included, never gets `reap.json`. A recorded worker that is gone, or whose pid another process
 * now holds, yields cancelled with a cancel request and `worker_lost` otherwise. Without a worker
 * pid, a job past the launch bound that never ran yields cancelled or `launch_failed`.
 *
 * @param {JobView} view - The job view.
 * @param {object} facts - The facts of the reader.
 * @param {boolean | null} facts.workerAlive - Whether the recorded worker process is alive.
 * @param {boolean} facts.cancelRequested - Whether `cancel.json` exists.
 * @param {number} facts.ageMs - The milliseconds since the job folder was created.
 * @param {'same' | 'other' | 'unchecked'} [facts.workerIdentity] - The identity read of the recorded worker; `other` counts as a gone worker.
 * @returns {{state: string, failureClass: string | null} | null} The reap record content, or null when no reap is due.
 */
export const reapDecision = (view, { workerAlive, cancelRequested, ageMs, workerIdentity = 'unchecked' }) => {
  if (view.terminal || view.source === 'ticket') return null;
  const cancelled = { state: 'cancelled', failureClass: null };
  if (view.workerPid !== null) {
    if (workerAlive === true && workerIdentity !== 'other') return null;
    return cancelRequested ? cancelled : { state: 'failed', failureClass: 'worker_lost' };
  }
  const recorded = view.recordedState === undefined ? view.state : view.recordedState;
  const launching = (recorded === null || recorded === 'queued') && ageMs <= LAUNCH_BOUND_MS;
  if (launching || recorded === 'running') return null;
  return cancelRequested ? cancelled : { state: 'failed', failureClass: 'launch_failed' };
};

/**
 * Chooses a closing record for a job without a retained outcome or a healthy worker.
 *
 * WHY: unreadable results need their own diagnosis even after cancellation. After a hung worker,
 * unreadable state can hide a run, so it cannot establish a failed launch.
 *
 * @param {JobView} view - The open view with the checked worker pid.
 * @param {object} facts - The final observations of the reaper.
 * @param {string[]} facts.unreadable - Files still unreadable after the second look.
 * @param {'cancel' | 'heartbeat' | null} facts.wedged - Why the worker was stopped, if wedged.
 * @param {boolean} facts.cancelRequested - Whether a cancel request exists.
 * @param {number} facts.ageMs - Job age at the decision.
 * @returns {ReturnType<typeof reapDecision>} The closing fields, or null without a pid while
 * still within the launch bound with absent or queued state, or with a recorded running state.
 */
export const closingRecord = (view, { unreadable, wedged, cancelRequested, ageMs }) => {
  if (unreadable.includes('result.json')) return { state: 'failed', failureClass: 'result_unreadable' };
  if (!wedged) return reapDecision(view, { workerAlive: false, cancelRequested, ageMs });
  if (cancelRequested) return { state: 'cancelled', failureClass: null };
  const ran = view.recordedState === 'running' || unreadable.includes('state.json');
  return { state: 'failed', failureClass: ran ? 'worker_unresponsive' : 'launch_failed' };
};

const createdOrder = (view) => (Number.isFinite(view.createdMs) && view.createdMs > 0 ? view.createdMs : isoToMs(view.createdAt) ?? 0);

const newestFirst = (views) =>
  views.toSorted((left, right) => createdOrder(right) - createdOrder(left) || String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')) || right.id.localeCompare(left.id));

const isLineage = (value) => isRecord(value) && Array.isArray(value.predecessors);

const selectByFilter = (views, { sessionId, all }) =>
  views
    .filter((view) => all || sessionId === null || view.sessionId === sessionId)
    .toSorted((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')));

const ownershipNotices = (view, lineage) =>
  view.sessionId !== null && !inLineage(view.id, view.sessionId, lineage) ? [`Job ${view.id} belongs to another session ${shortId(view.sessionId)}`] : [];

/**
 * Matches an exact id before considering a unique prefix.
 *
 * @template {{id: string}} Entry
 * @param {Entry[]} views - The entries with ids in the scan.
 * @param {string} reference - The checked job reference.
 * @returns {{ok: true, view: Entry} | {ok: false, error: import('./handlers/cli-contract.mjs').CommandError}} The match or the usage error.
 */
export const matchReference = (views, reference) => {
  const exact = views.find((view) => view.id === reference);
  if (exact) return { ok: true, view: exact };
  const matches = views.filter((view) => view.id.startsWith(reference));
  if (matches.length === 1) return { ok: true, view: matches[0] };
  if (matches.length === 0) return { ok: false, error: usage(`No job matches ${reference}.`) };
  return { ok: false, error: usage(`The prefix ${reference} matches ${matches.length} jobs; type a longer job id.`) };
};

const activeError = (view) => usage(view.reapPending
  ? `Job ${view.id} ended without a recorded result. Check /agy:status ${view.id}.`
  : `Job ${view.id} has not finished. Check /agy:status ${view.id}.`);

const isActive = (view) => !view.terminal;

const resultByDefault = (members) => {
  const candidates = newestFirst(members.filter((view) => view.kind !== 'gate' && view.source !== 'ticket'));
  const finished = candidates.find((view) => view.terminal);
  if (finished) return { ok: true, jobs: [finished], others: [], notices: [] };
  const active = candidates.find(isActive);
  return { ok: false, error: active ? activeError(active) : usage('No finished job of this session exists.') };
};

const selectWithReference = (views, lineage, reference, purpose) => {
  const match = matchReference(views, reference);
  if (!match.ok) return match;
  if (purpose === 'result' && (match.view.reapPending || isActive(match.view))) return { ok: false, error: activeError(match.view) };
  if (purpose === 'result' && match.view.source === 'ticket') return { ok: false, error: usage(`Job ${match.view.id} never started, so it has no result. Its launch ticket is ${match.view.state}.`) };
  return { ok: true, jobs: [match.view], others: [], notices: ownershipNotices(match.view, lineage) };
};

const selectInLineage = (views, lineage, reference, purpose) => {
  const checked = reference === null ? null : checkReference(reference);
  if (checked) return { ok: false, error: checked };
  if (purpose === 'cancel') {
    const target = cancelTarget(views, lineage, reference);
    return target.ok ? { ok: true, jobs: [target.view], others: [], notices: target.notices } : target;
  }
  if (reference !== null) return selectWithReference(views, lineage, reference, purpose);
  const members = views.filter((view) => inLineage(view.id, view.sessionId, lineage));
  if (purpose === 'result') return resultByDefault(members);
  return { ok: true, jobs: newestFirst(members), others: newestFirst(views.filter((view) => !members.includes(view))), notices: [] };
};

/**
 * Selects the jobs that one call acts on: by the session lineage without a reference, or by the reference across the workspace.
 *
 * Without a reference, `status` returns the jobs and pending tickets of the lineage newest first,
 * with the jobs of other sessions in `others`; `result` returns the newest terminal job of the
 * lineage, gate jobs and tickets left out, and an active job alone ends with an error that names it
 * and `/agy:status`; `cancel` follows `cancelTarget`. A reference matches the exact id or a unique
 * prefix among every view of the workspace for `status` and `result`, with an ownership notice
 * outside the lineage. An ambiguous prefix ends with `usage_error`. The older call form with a
 * filter object `{sessionId, all}` keeps its session filter until every handler passes a lineage.
 *
 * @param {JobView[]} views - The views of the jobs and pending tickets of the workspace.
 * @param {import('./session-links.mjs').Lineage | {sessionId: string | null, all: boolean}} lineage - The session lineage of the call, or the older filter object.
 * @param {string | null} [reference] - The job reference, or null without one.
 * @param {SelectionPurpose} [purpose] - The purpose of the call.
 * @returns {Selection | JobView[]} The selection; the older call form returns the filtered views, newest first.
 */
export const selectJobs = (views, lineage, reference = null, purpose = 'status') =>
  isLineage(lineage) ? selectInLineage(views, lineage, reference, purpose) : selectByFilter(views, lineage);

/**
 * Checks a job reference before any file access.
 *
 * A reference names an exact job id or a prefix of one, in lowercase letters, digits and hyphens,
 * at most 64 characters. Any other reference ends the call with `usage_error`.
 *
 * @param {string} reference - The raw job reference.
 * @returns {import('./handlers/cli-contract.mjs').CommandError | null} The usage error, or null for a well-formed reference.
 */
export const checkReference = (reference) =>
  typeof reference === 'string' && REFERENCE.test(reference)
    ? null
    : usage('A job reference holds 1 to 64 lowercase letters, digits or hyphens.');

/**
 * Selects the one job or pending ticket that a cancel acts on.
 *
 * Without a reference it takes the only active job or pending ticket of the lineage, and gate jobs
 * stay out; several candidates end with `usage_error`, which asks for an id. An exact id reaches
 * every session of the workspace and adds the ownership notice there. A prefix matches only the jobs
 * and tickets of the lineage, so a typo never reaches another session.
 *
 * @param {JobView[]} views - The views of the jobs and pending tickets of the workspace.
 * @param {import('./session-links.mjs').Lineage} lineage - The session lineage of the call.
 * @param {string | null} reference - The checked job reference, or null.
 * @returns {Target} The target, or the error that ends the call.
 */
export const cancelTarget = (views, lineage, reference) => {
  const members = views.filter((view) => inLineage(view.id, view.sessionId, lineage));
  if (reference === null) {
    const active = newestFirst(members.filter((view) => isActive(view) && view.kind !== 'gate'));
    if (active.length === 1) return { ok: true, view: active[0], notices: [] };
    if (active.length === 0) return { ok: false, error: usage('No active job of this session to cancel.') };
    return { ok: false, error: usage(`${active.length} jobs are active: ${active.map((view) => view.id).join(', ')}. Pass the job id to cancel.`) };
  }
  const exact = views.find((view) => view.id === reference);
  if (exact) return { ok: true, view: exact, notices: ownershipNotices(exact, lineage) };
  const match = matchReference(members, reference);
  return match.ok ? { ok: true, view: match.view, notices: [] } : match;
};

const conversationOf = (view) => view.conversationId ?? view.followUp?.conversationId ?? null;

const isLiveTicket = (view) => view.source === 'ticket' && !view.terminal;

// WHY: a follow-up names its own predecessor, so a predecessor whose folder is gone still shows, as pruned, before it.
const lineageEntries = (members) => {
  const present = new Set(members.map((view) => view.id));
  const entries = members.flatMap((view) => {
    const predecessor = view.followUp?.jobId;
    const pruned = predecessor && !present.has(predecessor) ? [{ jobId: predecessor, pruned: true, view: null }] : [];
    return [...pruned, { jobId: view.id, pruned: false, view }];
  });
  return entries.filter((entry, at) => entries.findIndex((other) => other.jobId === entry.jobId) === at);
};

const driverOf = (members, tickets) => {
  if (members.some((view) => isActive(view) || view.conversationLease === 'live')) return 'driven';
  if (members.some((view) => view.conversationLease === 'held')) return 'held';
  return tickets.length > 0 ? 'ticketed' : 'idle';
};

const conversationRecord = (conversationId, members, tickets) => {
  const ordered = newestFirst(members).toReversed();
  const entries = lineageEntries(ordered);
  const creating = entries[0];
  return {
    conversationId,
    creatingJobId: creating.jobId,
    creatingKind: creating.view?.kind ?? ordered[0].kind,
    jobs: entries.map(({ jobId, pruned }) => ({ jobId, pruned })),
    driver: driverOf(members, tickets),
    agyVersions: entries.map((entry) => entry.view?.agyVersion ?? null),
    newestMs: createdOrder(ordered.at(-1)),
  };
};

/**
 * Derives the record of every conversation from the job views of a workspace.
 *
 * Each follow-up names its predecessor, so each conversation has one linear lineage, ordered by
 * creation time. A predecessor whose folder is gone shows as pruned before the follow-up that names
 * it. The driver state reads the jobs, the conversation leases and the pending tickets that name the
 * conversation: driven while a job runs or a live holder keeps the lease, held while a surviving agy
 * process keeps it, ticketed while a ticket names it, idle otherwise.
 *
 * @param {JobView[]} views - The views of the jobs and pending tickets of the workspace.
 * @returns {ConversationRecord[]} One record per conversation id, newest conversation first.
 */
export const followUpLineages = (views) => {
  const jobs = views.filter((view) => view.source !== 'ticket' && conversationOf(view) !== null);
  const ids = [...new Set(jobs.map(conversationOf))];
  return ids
    .map((id) =>
      conversationRecord(
        id,
        jobs.filter((view) => conversationOf(view) === id),
        views.filter((view) => isLiveTicket(view) && conversationOf(view) === id),
      ),
    )
    .toSorted((left, right) => right.newestMs - left.newestMs)
    .map(({ newestMs, ...record }) => record);
};
