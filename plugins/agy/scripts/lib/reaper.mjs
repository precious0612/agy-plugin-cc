// SPDX-License-Identifier: Apache-2.0
/** @file Stops the runs of dead and wedged workers after identity and provenance checks, and writes their missing terminal records. */

import { randomBytes } from 'node:crypto';
import { lstatSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import * as backend from './backend.mjs';
import { staleHolder } from './concurrency.mjs';
import { COMPANION_ENTRY } from './handlers/cli-contract.mjs';
import { closingRecord, jobView } from './job-control.mjs';
import { census, censusEntry, commandLine, killTreeIfSame, pidAlive, readIdentity, signalGroupIfSame, spawnDetached } from './process.mjs';
import * as redactLogs from './redact-logs.mjs';
import { createReapAttempt, readDrain, readLedger, writeDrain } from './state-containment.mjs';
import { listLeases, readLease, reclaimLease, releaseLease, renewLease, takeLease } from './state-leases.mjs';
import { pruneTickets } from './state-tickets.mjs';
import { addReapRequest, hasLive, isWorkspaceKey, listLive, listReapRequests, removeLive, removeReapRequest } from './state-live.mjs';
import { SCHEMA_VERSION, checkStateRootArgument, createExclusive, exists, isJobId, openRoot, readJobRecords, readChecked } from './state.mjs';
import { bounds, containmentPlan, identityVerdict, namesWorker, parentageTie, parseShorterBounds, sameIdentity, stopPlan, workerVerdict } from './supervision.mjs';

/** Whether the SessionStart entry scans the live index; the owning package sets it once the reaper is implemented. */
export const ACTIVE = true;

const POLL_MS = 100;
// WHY: a transient failure of ps or of the CIM query passes within a few reads, so a check reads again twice before it reports an unknown process.
const IDENTITY_READS = 3;
const GONE = Object.freeze({ status: 'gone' });
const UNKNOWN = Object.freeze({ status: 'unknown' });

// WHY: macOS ps still reports an identity for a process whose parent has not collected it.
const isDefunct = (line) => process.platform === 'darwin' && line === '<defunct>';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = () => new Date().toISOString();

/**
 * Gives the bounds in force for a job in this process: the class bounds of its kind and profile, shortened by `AGYCC_SHORT_BOUNDS`.
 *
 * The setting holds a JSON object of bound paths and shorter values in milliseconds. It can only
 * shorten a bound, so test runs reach the long bounds within seconds and no setting extends a run.
 *
 * @param {{kind?: string, profile?: string} | undefined} request - The job request, or undefined for the bounds of the reaper and of the live-index scan.
 * @returns {import('./supervision.mjs').Bounds} The bounds.
 */
export const boundsInForce = (request) =>
  bounds(request?.kind ?? 'review', request?.profile ?? '', { platform: process.platform, shorter: parseShorterBounds(process.env.AGYCC_SHORT_BOUNDS) });

const jobDirOf = (stateRoot, workspaceKey, jobId) => join(stateRoot, 'workspaces', workspaceKey, 'jobs', jobId);

// WHY: a link in place of a job folder must never lead the reaper to read or write records outside the state root, so it counts as a gone folder.
const plainFolder = (path) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

const heartbeatMs = (dir) => {
  try {
    return statSync(join(dir, 'heartbeat')).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * Checks for a file without letting an inaccessible job interrupt the workspace scan.
 *
 * WHY: an unsuccessful lookup cannot establish that a drain ended the run.
 *
 * @param {string} dir - The job folder.
 * @param {string} name - The file name.
 * @returns {boolean | null} Presence, or null when the lookup failed.
 */
const fileSeen = (dir, name) => {
  try {
    return exists(join(dir, name));
  } catch {
    return null;
  }
};

/**
 * Reads a timestamp from a job record.
 *
 * WHY: damaged fields must not be coerced into dates.
 *
 * @param {unknown} value - The recorded timestamp.
 * @returns {number | null} Epoch milliseconds, or null without a readable time.
 */
const timestampMs = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Gives the heartbeat age, counting a missing heartbeat past the deadline as infinitely old.
 *
 * WHY: the worker can hang after claiming the job even if its launch record is damaged.
 *
 * @param {string} dir - The job folder.
 * @param {import('./job-control.mjs').LaunchRecord | undefined} launch - The launch record.
 * @param {number} ackDeadlineMs - Time allowed for the first heartbeat.
 * @param {number} nowMs - The clock.
 * @param {ReturnType<typeof claimOf>} [claim] - A claim already observed during this check.
 * @returns {number} The age in milliseconds; 0 for a missing heartbeat before the deadline.
 */
const heartbeatAge = (dir, launch, ackDeadlineMs, nowMs, claim) => {
  const beat = heartbeatMs(dir);
  if (beat !== null) return nowMs - beat;
  const deadline = timestampMs(launch?.ackDeadline);
  if (deadline !== null) return nowMs > deadline ? Infinity : 0;
  const claimed = timestampMs((claim ?? claimOf(dir))?.at);
  return claimed !== null && nowMs > claimed + ackDeadlineMs ? Infinity : 0;
};

/**
 * Judges whether a live entry needs the reaper based on the job folder, worker pid, heartbeat and acknowledgment.
 *
 * WHY: a missing cancel timestamp still warrants a pass because the reaper checks for a late acknowledgment.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {{jobId: string, workspaceKey: string}} entry - The live entry.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds in force.
 * @param {number} nowMs - The clock.
 * @returns {boolean} True when the reaper should handle the job.
 */
export const needsReaper = (stateRoot, entry, limits, nowMs) => {
  const dir = jobDirOf(stateRoot, entry.workspaceKey, entry.jobId);
  if (!plainFolder(dir)) return true;
  const records = readJobRecords(dir, entry.jobId);
  const view = jobView(records);
  if (view.workerPid === null) return nowMs - records.createdMs > limits.launchBoundMs;
  if (!pidAlive(view.workerPid)) return true;
  if (view.terminal) {
    const beat = heartbeatMs(dir);
    return beat === null || nowMs - beat > limits.heartbeatStaleMs;
  }
  if (heartbeatAge(dir, records.launch, limits.ackDeadlineMs, nowMs) > limits.heartbeatStaleMs) return true;
  const requested = timestampMs(records.cancel?.requestedAt) ?? 0;
  return !records.state?.cancelAcknowledgedAt && nowMs - requested >= limits.cancelAckMs && fileSeen(dir, 'cancel.json') === true;
};

/**
 * Starts a detached reaper for one workspace, or files a reaper request when the reaper lease is held.
 *
 * The start files its request first, so a holder that releases its lease meanwhile still finds it.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string | null} jobId - The job that triggered the start, or null.
 * @param {import('./state-live.mjs').ReapRequest['requester']} [requester] - The caller kind that the request records.
 * @returns {{started: boolean, requested: boolean}} Whether a reaper started or a request was filed.
 */
export const startReaper = (stateRoot, workspaceKey, jobId, requester = 'reader') => {
  if (!isWorkspaceKey(workspaceKey) || (jobId !== null && !isJobId(jobId))) return { started: false, requested: false };
  addReapRequest(stateRoot, { jobId, workspaceKey, requester });
  const lease = readLease(stateRoot, { kind: 'reaper', workspaceKey, key: null });
  const ageMs = lease ? Date.now() - (Date.parse(lease.takenAt) || 0) : Infinity;
  if (lease && ageMs <= boundsInForce(undefined).reaper.leaseStaleMs) return { started: false, requested: true };
  const child = spawnDetached(process.execPath, [COMPANION_ENTRY, 'reap', '--state-root', stateRoot, '--workspace', workspaceKey, ...(jobId ? ['--job', jobId] : [])], {
    cwd: stateRoot,
    env: process.env,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  // WHY: a failed spawn emits an error event later; the request stays for the next start, so the event must not crash the caller.
  child.once('error', () => {});
  child.unref();
  return { started: Boolean(child.pid), requested: true };
};

/**
 * Starts the reaper of each workspace whose live entries need one.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {{jobId: string | null, workspaceKey: string}[]} entries - The candidate entries.
 * @param {import('./state-live.mjs').ReapRequest['requester']} requester - The caller kind.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds in force.
 * @param {{force?: boolean}} [options] - With `force`, every entry starts its reaper without the liveness read.
 * @returns {string[]} The workspaces whose reaper started or got a request.
 */
export const startReapersFor = (stateRoot, entries, requester, limits, { force = false } = {}) => {
  const nowMs = Date.now();
  const due = entries.filter((entry) => isWorkspaceKey(entry.workspaceKey) && (force || needsReaper(stateRoot, entry, limits, nowMs)));
  const byWorkspace = new Map(due.map((entry) => [entry.workspaceKey, entry.jobId ?? null]));
  return [...byWorkspace].filter(([key, jobId]) => startReaper(stateRoot, key, jobId, requester).requested).map(([key]) => key);
};

/**
 * Validates the live index at SessionStart and starts the reaper of each workspace with an entry that needs it.
 *
 * A link, a malformed entry or a state root that fails its checks starts nothing. The scan reads one
 * folder and the records of the listed jobs; it starts no agy process and sends no signal.
 *
 * @param {import('./session-records.mjs').HookContext} context - The hook context.
 * @returns {Promise<void>} Settles within the hook timeout.
 */
export const scanLiveIndex = async (context) => {
  if (!checkStateRootArgument(context.stateRoot, context.pluginRoot).ok) return;
  const opened = openRoot(context.stateRoot, { create: false });
  if (!opened.ok) return;
  const { entries } = listLive(opened.root);
  startReapersFor(opened.root, entries, 'session-start', boundsInForce(undefined));
};

/**
 * Reads the ledger without confusing a failed read with an empty run.
 *
 * WHY: an unavailable ledger can hide the only identity of agy.
 *
 * @param {string} dir - The job folder.
 * @returns {import('./state-containment.mjs').LedgerEntry[] | null} Entries, or null on failure.
 */
const ledgerOf = (dir) => {
  try {
    return readLedger(dir);
  } catch {
    return null;
  }
};

/**
 * Reads a worker claim separately from the launch record.
 *
 * WHY: the claim can identify the worker even when neither launch nor state can be read.
 *
 * @param {string} dir - The job folder.
 * @returns {{pid: number, at: string} | null | undefined} The claim, null on failure, undefined if absent.
 */
const claimOf = (dir) => {
  try {
    const read = readChecked(join(dir, 'worker-claim.json'), { maxBytes: Infinity });
    if (read.status === 'absent') return undefined;
    const pid = read.value?.pid;
    return Number.isInteger(pid) && pid > 0 ? read.value : null;
  } catch {
    return null;
  }
};

/**
 * Evidence from one handling of a job.
 *
 * @typedef {object} JobObservation
 * @property {import('./job-control.mjs').JobRecords} records - The latest records.
 * @property {import('./job-control.mjs').JobView} view - The view of those records.
 * @property {ReturnType<typeof claimOf>} claim - The worker claim or its read status.
 * @property {ReturnType<typeof ledgerOf>} ledger - Entries or null on failure.
 * @property {RunLook['runRecord']} runRecord - The retained agy identity and local log path.
 * @property {number | null} workerPid - The worker pid from this or a previous read.
 * @property {boolean} terminal - Whether any read found an outcome.
 * @property {boolean} hasResult - Whether any read found a valid result.
 * @property {boolean} cancelRequested - Whether the cancel file exists.
 * @property {boolean} ran - Whether any read saw the running state.
 * @property {number | null} agyPid - The agy pid even if its identity was incomplete.
 */

/**
 * Folds a folder read into the evidence of one handling.
 *
 * INVARIANT: within one handling, terminal and result evidence accumulate. The last
 * request, run identity and worker pid persist until a read supplies a replacement.
 * WHY: the ledger can outlive readable state, but the log path always belongs to this folder.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @param {JobObservation} [prior] - Evidence from the preceding read.
 * @returns {JobObservation} This read and the facts retained across reads.
 */
const observeJob = (dir, jobId, prior) => {
  const records = readJobRecords(dir, jobId);
  if (!records.request && prior?.records.request) {
    records.request = prior.records.request;
    records.createdMs = prior.records.createdMs;
  }
  const view = jobView(records);
  const claim = claimOf(dir);
  const ledger = ledgerOf(dir);
  const agy = ledger?.find((entry) => entry.origin === 'agy');
  const runRecord = runRecordOf(records.state?.agy, dir, jobId) ?? prior?.runRecord ??
    (agy ? runRecordOf({ ...agy.identity, pgid: agy.pgid }, dir, jobId) : null);
  return {
    records, view, claim, ledger, runRecord,
    workerPid: view.workerPid ?? claim?.pid ?? prior?.workerPid ?? null,
    terminal: view.terminal || Boolean(prior?.terminal),
    hasResult: Boolean(records.result || prior?.hasResult),
    cancelRequested: Boolean(records.cancel) || fileSeen(dir, 'cancel.json') === true,
    ran: view.recordedState === 'running' || Boolean(prior?.ran),
    agyPid: records.state?.agy?.pid ?? prior?.agyPid ?? null,
  };
};

/**
 * The result of a check of a recorded process: verified with its identity, gone, or unknown after a failed read or provenance check.
 *
 * @typedef {{status: 'verified', identity: import('./process.mjs').ProcessIdentity} | {status: 'gone'} | {status: 'unknown', reason?: 'log_path_mismatch'}} ProcessCheck
 */

/**
 * Checks a worker against the read that identified it.
 *
 * WHY: a failed read or uncertain provenance cannot justify either closing the job or signalling.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {JobObservation} job - The read naming the worker.
 * @returns {Promise<ProcessCheck>} The verified identity or the reason to withhold a signal.
 */
const checkWorker = async (stateRoot, { records, claim, workerPid: pid }) => {
  const worker = records.state?.worker;
  const recorded = worker?.pid === pid && worker.startedAt && worker.command ? worker : null;
  const read = await readIdentity(pid, { reads: IDENTITY_READS });
  const live = read.status === 'live';
  const line = live ? await commandLine(pid) : null;
  if (isDefunct(line)) return GONE;
  const launchMs = Date.parse(records.launch?.spawnedAt ?? '');
  const spawnedAtMs = Number.isFinite(launchMs) ? launchMs : Date.parse(claim?.at ?? '');
  const facts = {
    read,
    recorded,
    commandLine: line,
    startedAtMs: live && !recorded ? ((await censusEntry(pid))?.startedAtMs ?? null) : null,
    spawnedAtMs: Number.isFinite(spawnedAtMs) ? spawnedAtMs : null,
  };
  const verdict = workerVerdict(facts, { stateRoot, jobId: records.id });
  if (verdict !== 'verified') return verdict === 'gone' ? GONE : UNKNOWN;
  const { startedAt, command } = read.identity;
  return { status: 'verified', identity: { pid, startedAt, command } };
};

/**
 * Reads state after the cancellation deadline and any outstanding second look.
 *
 * WHY: a state retry before cancellation cannot spend the worker's acknowledgment time.
 * A damaged state first seen at the deadline can itself hide an acknowledgment.
 *
 * @param {string} dir - The job folder.
 * @param {JobObservation} first - The observation with the unacknowledged request.
 * @param {number} cancelAckMs - Time allowed to acknowledge.
 * @param {Set<string>} retried - Files that received a delayed read in this handling.
 * @returns {Promise<JobObservation>} The observation after both allowances.
 */
const readAcknowledgment = async (dir, first, cancelAckMs, retried) => {
  const { id, cancel, unreadable } = first.records;
  const checkedAt = Date.now();
  const requested = timestampMs(cancel?.requestedAt) ?? checkedAt;
  let deadline = requested + cancelAckMs;
  if (unreadable.includes('state.json') && !retried.has('state.json')) {
    retried.add('state.json');
    deadline = Math.max(deadline, checkedAt + cancelAckMs);
  }
  while (Date.now() < deadline) await delay(Math.min(deadline - Date.now(), 2_147_483_647));
  // WHY: read the acknowledgment again just before takeover so a worker that acknowledges late keeps its run.
  const job = observeJob(dir, id, first);
  if (!job.records.unreadable.includes('state.json') || retried.has('state.json')) return job;
  retried.add('state.json');
  await delay(cancelAckMs);
  return observeJob(dir, id, job);
};

/**
 * Confirms a missed cancellation acknowledgment or two stale heartbeats.
 *
 * WHY: an acknowledgment leaves the heartbeat rule in force even after a delayed state read.
 *
 * @param {string} dir - The job folder.
 * @param {JobObservation} first - The read naming the verified worker.
 * @param {import('./supervision.mjs').Bounds} limits - The job bounds.
 * @param {Set<string>} retried - Files that received their delayed read in this handling.
 * @returns {Promise<{job: JobObservation, wedged: 'cancel' | 'heartbeat'} | null>} The last observation and wedge reason, or null if healthy.
 */
const confirmWedged = async (dir, first, limits, retried) => {
  let job = first;
  if (first.cancelRequested && !first.records.state?.cancelAcknowledgedAt) {
    job = await readAcknowledgment(dir, first, limits.cancelAckMs, retried);
    if (!job.records.state?.cancelAcknowledgedAt) return { job, wedged: 'cancel' };
  }
  const launch = job.records.launch ?? first.records.launch;
  const claim = job.claim ?? first.claim;
  if (heartbeatAge(dir, launch, limits.ackDeadlineMs, Date.now(), claim) <= limits.heartbeatStaleMs) return null;
  await delay(limits.wedgeRereadMs);
  job = observeJob(dir, first.records.id, job);
  const age = heartbeatAge(dir, job.records.launch ?? launch, limits.ackDeadlineMs, Date.now(), job.claim ?? claim);
  return age > limits.heartbeatStaleMs ? { job, wedged: 'heartbeat' } : null;
};

const killProcessGroup = async (member) => {
  const sent = process.platform === 'win32' ? await killTreeIfSame(member) : await signalGroupIfSame(member, 'SIGKILL');
  return { signal: process.platform === 'win32' ? 'taskkill' : 'SIGKILL', at: iso(), target: process.platform === 'win32' ? 'tree' : 'group', pid: member.pid, pgid: sent.pgid ?? null, sent: sent.sent, reason: sent.reason };
};

/**
 * Builds the run record from a state or ledger identity.
 *
 * WHY: a copied folder must never authorize signals for the original log path.
 *
 * @param {object | undefined} agy - The recorded agy fields.
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @returns {import('./backend-print-stop.mjs').RunRecord | null} The run, or null without a full identity.
 */
const runRecordOf = (agy, dir, jobId) => {
  if (!agy || !Number.isInteger(agy.pid) || typeof agy.startedAt !== 'string' || typeof agy.command !== 'string') return null;
  return { pid: agy.pid, pgid: agy.pgid ?? null, startedAt: agy.startedAt, command: agy.command, jobId, logPath: join(dir, 'agy.log'), transport: agy.transport };
};

/**
 * Checks the recorded agy process of a run: a fresh identity read and the provenance check of the adapter.
 *
 * @param {import('./backend-print-stop.mjs').RunRecord | null} runRecord - The recorded run, or null without one.
 * @returns {Promise<ProcessCheck>} The verified agy process; gone without a record or for a gone or reused pid; unknown without proof that the process belongs to the job.
 */
const checkAgy = async (runRecord) => {
  if (!runRecord) return GONE;
  const read = await readIdentity(runRecord.pid, { reads: IDENTITY_READS });
  if (read.status === 'unreadable') return UNKNOWN;
  if (identityVerdict(read, runRecord) === 'gone') return GONE;
  const line = await commandLine(runRecord.pid);
  if (line === null) return UNKNOWN;
  if (isDefunct(line)) return GONE;
  const { pid, startedAt, command } = read.identity;
  if (!backend.isRunProcess(runRecord, { pid, startedAt, command, commandLine: line })) return { status: 'unknown', reason: 'log_path_mismatch' };
  return { status: 'verified', identity: { pid, startedAt, command } };
};

const logPathMismatch = (check) => check.status === 'unknown' && check.reason === 'log_path_mismatch';

const recordedIdentityOf = (runRecord) => ({ pid: runRecord.pid, startedAt: runRecord.startedAt, command: runRecord.command });

/**
 * Determines whether a recorded process has ended.
 *
 * WHY: macOS can keep the entry of an exited child until its parent collects it.
 *
 * @param {import('./process.mjs').ProcessIdentity} member - The recorded identity.
 * @param {number} [reads] - Identity read attempts.
 * @returns {Promise<boolean>} True only with evidence of exit or pid reuse.
 */
const processEnded = async (member, reads = 1) => {
  const read = await readIdentity(member.pid, { reads });
  return identityVerdict(read, member) === 'gone' || (process.platform === 'darwin' && isDefunct(await commandLine(member.pid)));
};

/**
 * Waits for evidence that a process ended.
 *
 * WHY: the signal return value cannot prove exit, and the final poll can straddle the deadline.
 *
 * @param {import('./process.mjs').ProcessIdentity} member - The recorded identity.
 * @param {number} boundMs - The grace period.
 * @returns {Promise<boolean>} Whether any read showed the process gone.
 */
const waitGone = async (member, boundMs) => {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (await processEnded(member)) return true;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(POLL_MS, remaining));
  }
  return processEnded(member);
};

const censusTargets = (snapshot, verified, at) =>
  snapshot.entries
    .filter((entry) => !verified.some((agy) => sameIdentity(agy, entry.identity)) && parentageTie(entry, snapshot, verified))
    .map((entry) => ({ identity: entry.identity, parentPid: entry.parentPid, pgid: entry.pgid, origin: 'other', firstSeenAt: at, openStep: null }));

const mergeTargets = (left, right) => [...left, ...right.filter((entry) => !left.some((other) => sameIdentity(other.identity, entry.identity)))];

const endGroups = async (plan, signal) =>
  Promise.all(
    process.platform === 'win32'
      ? plan.trees.map(async (member) => {
          const sent = await killTreeIfSame(member);
          return { signal: 'taskkill', at: iso(), target: 'tree', pid: member.pid, pgid: null, sent: sent.sent, reason: sent.reason };
        })
      : plan.groups.map(async ({ member }) => {
          const sent = await signalGroupIfSame(member, signal);
          return { signal, at: iso(), target: 'group', pid: member.pid, pgid: sent.pgid, sent: sent.sent, reason: sent.reason };
        }),
  );

/**
 * Contains the targets that the reaper verified itself: group signals with the descendant grace on POSIX, tree kills on Windows, then the final census.
 *
 * @param {import('./state-containment.mjs').LedgerEntry[]} targets - The verified targets.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @returns {Promise<{signals: object[], survivors: object[], finalCensus: {at: string, liveMembers: number}}>} The containment report.
 */
const containTargets = async (targets, limits) => {
  const planNow = async () => containmentPlan(targets, await census(process.platform));
  const first = await planNow();
  const terms = first.live.length > 0 ? await endGroups(first, 'SIGTERM') : [];
  const deadline = Date.now() + limits.descendantGraceMs;
  let plan = await planNow();
  while (terms.length > 0 && plan.live.length > 0 && Date.now() < deadline) {
    await delay(limits.census.containmentPollMs);
    plan = await planNow();
  }
  const kills = plan.live.length > 0 ? await endGroups(plan, 'SIGKILL') : [];
  if (kills.length > 0) await delay(limits.census.survivorRecheckMs);
  const final = kills.length > 0 ? await planNow() : plan;
  return { signals: [...terms, ...kills], survivors: final.live, finalCensus: { at: iso(), liveMembers: final.live.length } };
};

/**
 * The look of a reaper at a recorded run before it signals: the agy check, a census and the targets that the census ties to the verified agy process.
 *
 * @typedef {object} RunLook
 * @property {string} at - When the look began, in ISO 8601.
 * @property {import('./backend-print-stop.mjs').RunRecord | null} runRecord - The recorded run, or null without one.
 * @property {ProcessCheck} agy - The check of the recorded agy process.
 * @property {import('./supervision.mjs').ContainmentPlan} ledgerPlan - The plan of the ledger against the census and the verified agy process.
 * @property {import('./state-containment.mjs').LedgerEntry[]} targets - The live ledger entries and the census entries that the census ties to the verified agy process.
 */

/**
 * Takes a census and records its ties to the verified agy process of a job.
 *
 * WHY: the census must precede the first signal while agy still parents its descendants.
 *
 * @param {JobObservation} job - The run identity and ledger from the same observation.
 * @param {ProcessCheck} agy - The check of the recorded agy process.
 * @returns {Promise<RunLook>} The look.
 */
const lookAtRun = async ({ ledger, runRecord }, agy) => {
  const at = iso();
  const verified = agy.status === 'verified' ? [agy.identity] : [];
  const before = await census(process.platform);
  const ledgerPlan = containmentPlan(ledger ?? [], before, verified);
  const targets = mergeTargets(
    ledgerPlan.live.filter((entry) => entry.origin !== 'agy'),
    censusTargets(before, verified, at),
  );
  return { at, runRecord, agy, ledgerPlan, targets };
};

/**
 * Delivers the recorded stop sequence of the platform to a verified agy process until it ends or a step sends nothing.
 *
 * The sequence holds only the methods that the adapter offers on the platform, so on Windows it
 * reaches the tree kill at once.
 *
 * @param {import('./backend-print-stop.mjs').RunRecord} runRecord - The recorded run.
 * @param {import('./process.mjs').ProcessIdentity} agy - The verified agy process.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @param {(report: import('./backend-print-stop.mjs').StopReport) => void} [onReport] - Receives the report of each step right after the step.
 * @returns {Promise<import('./backend-print-stop.mjs').StopReport[]>} The report of each step that ran.
 */
const deliverRecordedStop = async (runRecord, agy, limits, onReport = () => {}) => {
  const steps = stopPlan(backend.capabilities(), process.platform, limits).recordedSteps;
  const deliverFrom = async (at, reports) => {
    if (at >= steps.length) return reports;
    const report = await backend.stopRecorded(runRecord, steps[at].method);
    onReport(report);
    const ended = report.signals.length === 0 || (await waitGone(agy, steps[at].graceMs));
    return ended ? [...reports, report] : deliverFrom(at + 1, [...reports, report]);
  };
  return deliverFrom(0, []);
};

/**
 * Stops a recorded run and contains the descendants tied to verified agy processes.
 *
 * INVARIANT: an unverified ledger entry receives no signal. A failed identity read leaves a
 * potential survivor, so a later pass needs the live entry even after the last drain attempt.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @param {string} reaperId - The reaper id.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @param {RunLook} look - The check and census for this attempt.
 * @param {RunLook | null} [earlier] - The look before a kill of the worker, whose ties count beside the ties of this attempt; null without such a kill.
 * @returns {Promise<{done: boolean, survivors: object[]}>} Whether containment ended, with the survivors.
 * @throws {Error} When a containment record cannot be written.
 */
const stopRecordedRun = async (dir, jobId, reaperId, limits, look, earlier = null) => {
  const { at, runRecord, agy } = look;
  // WHY: a kill that ended agy before this look, as the tree kill of a wedged worker on Windows does, leaves the ties that the earlier look recorded.
  const targets = earlier ? mergeTargets(look.targets, earlier.targets) : look.targets;
  const unverified = look.ledgerPlan.unverified.filter((entry) => !targets.some((target) => sameIdentity(target.identity, entry.identity)));
  const reports = agy.status === 'verified' ? await deliverRecordedStop(runRecord, agy.identity, limits) : [];
  const contained = await containTargets(targets, limits);
  const ended = agy.status === 'gone' || (await processEnded(runRecord, IDENTITY_READS));
  const agySurvivors = ended ? [] : [{ identity: recordedIdentityOf(runRecord), parentPid: 0, pgid: runRecord.pgid, origin: 'agy', firstSeenAt: at, openStep: null }];
  const survivors = [...agySurvivors, ...contained.survivors];
  const signals = [...reports.flatMap((report) => report.signals), ...contained.signals];
  const failures = [
    ...(agy.status === 'unknown' ? [{ check: 'identity', pid: runRecord.pid, reason: 'unreadable' }] : []),
    ...reports.flatMap((report) => report.failures).filter((failure) => failure.check === 'signal'),
    ...contained.signals.filter((signal) => !signal.sent).map((signal) => ({ check: 'signal', pid: signal.pid, reason: signal.reason })),
  ];
  const attempt = createReapAttempt(dir, { jobId, reaperId, target: agy.status === 'gone' ? 'descendants' : 'agy', failureClass: null, signals, failures, at });
  const done = survivors.length === 0 || attempt >= limits.reaper.attempts;
  if (done) {
    writeDrain(dir, {
      jobId,
      owner: 'reaper',
      end: 'stop',
      pipesClosed: false,
      signals,
      survivors,
      unverified,
      finalCensus: { at: iso(), liveMembers: survivors.length },
      failures,
      completedAt: iso(),
    });
  }
  return { done, survivors };
};

/**
 * Stops a verified wedged worker and waits for its exit.
 *
 * WHY: the worker kill can end agy too, so the census must preserve ties before delivery.
 * A refused signal can mean a failed identity read even when its reason says gone.
 *
 * @param {JobObservation} job - The observation before the kill.
 * @param {import('./process.mjs').ProcessIdentity} worker - The verified worker.
 * @param {'cancel' | 'heartbeat'} wedged - The reason for takeover.
 * @param {import('./supervision.mjs').Bounds} limits - The job bounds.
 * @returns {Promise<{earlier: RunLook, signal: import('./backend-print-stop.mjs').SignalRecord, wedged: 'cancel' | 'heartbeat', ended: boolean}>} The signal and exit evidence.
 */
const takeOverWedged = async (job, worker, wedged, limits) => {
  const earlier = await lookAtRun(job, await checkAgy(job.runRecord));
  const signal = await killProcessGroup(worker);
  const ended = await waitGone(worker, limits.descendantGraceMs);
  return { earlier, signal, wedged, ended };
};

/**
 * Reserves one shared retry for the files that still need a delayed read.
 *
 * WHY: only a missing outcome or worker makes a damaged result or launch relevant.
 * State can also identify the run behind an existing outcome.
 *
 * @param {JobObservation} job - The latest evidence.
 * @param {Set<string>} retried - Files that received their delayed read.
 * @param {import('./supervision.mjs').Bounds} limits - The job bounds.
 * @returns {number | null} The wait in milliseconds, or null if nothing needs another read.
 */
const retryDelay = (job, retried, limits) => {
  const needed = job.records.unreadable.filter((name) => {
    if (retried.has(name)) return false;
    if (name === 'result.json') return !job.terminal;
    if (name === 'launch.json') return job.workerPid === null;
    return name === 'state.json';
  });
  if (!needed.length) return null;
  needed.forEach((name) => retried.add(name));
  return job.cancelRequested ? limits.cancelAckMs : limits.wedgeRereadMs;
};

/**
 * Records a worker signal beside an outcome that the reaper kept.
 *
 * WHY: a refused signal must not produce a kill notice, and an independent exit needs no attempt.
 *
 * @param {string} dir - The job folder.
 * @param {string} reaperId - The reaper id.
 * @param {JobObservation} job - The final observation.
 * @param {Awaited<ReturnType<typeof takeOverWedged>>} takeover - The signal and exit evidence.
 * @returns {void}
 * @throws {Error} When the attempt cannot be written.
 */
const recordWorkerAttempt = (dir, reaperId, job, { signal, ended }) => {
  if (!signal.sent && (ended || !job.hasResult)) return;
  createReapAttempt(dir, {
    jobId: job.records.id, reaperId, target: 'worker', at: iso(),
    failureClass: signal.sent ? 'worker_unresponsive' : null,
    signals: [signal],
    failures: signal.sent ? [] : [{ check: 'signal', pid: signal.pid, reason: signal.reason }],
  });
};

/**
 * Preserves a known outcome or creates the missing terminal record exclusively.
 *
 * WHY: the worker can finish during the kill and a reader can win the exclusive create.
 * The launch bound applies at the decision after all checks and waits.
 *
 * @param {string} dir - The job folder.
 * @param {string} reaperId - The reaper id.
 * @param {JobObservation} job - The final observation.
 * @param {Awaited<ReturnType<typeof takeOverWedged>> | null} takeover - The worker stop, if any.
 * @returns {boolean} Whether the job has an outcome.
 * @throws {Error} When a terminal record or attempt cannot be written.
 */
const closeJob = (dir, reaperId, job, takeover) => {
  const { records, view, workerPid, cancelRequested } = job;
  if (!job.terminal) {
    const wedged = takeover?.wedged ?? null;
    const decision = closingRecord(
      { ...view, workerPid, recordedState: job.ran ? 'running' : view.recordedState },
      { unreadable: records.unreadable, wedged, cancelRequested, ageMs: Date.now() - records.createdMs },
    );
    if (!decision) return false;
    const evidence = {
      workerPid, reaperId,
      ...(wedged ? { wedged } : { workerAlive: false }),
      ...(records.unreadable.includes('result.json') ? { unreadable: ['result.json'] } : {}),
    };
    if (createExclusive(join(dir, 'reap.json'), { schemaVersion: SCHEMA_VERSION, ...decision, at: iso(), evidence })) return true;
  }
  if (takeover) recordWorkerAttempt(dir, reaperId, job, takeover);
  return true;
};

/**
 * Determines whether a drain ended the run and named an agy survivor.
 *
 * WHY: either owner can leave a survivor that still requires a verified stop.
 *
 * @param {string} dir - The job folder.
 * @returns {{done: boolean, named: boolean, unknown: boolean}} Drain presence, survivor evidence and failed lookups.
 */
const drainFacts = (dir) => {
  const worker = fileSeen(dir, 'drain.json');
  const reaper = fileSeen(dir, 'reap-drain.json');
  const reports = [worker && readDrain(dir, 'worker'), reaper && readDrain(dir, 'reaper')];
  const named = reports.some((report) => Array.isArray(report?.survivors) && report.survivors.some((entry) => entry?.origin === 'agy'));
  const unknown = reports.some((report) => report === null || report === undefined);
  return { done: worker === true || reaper === true, named, unknown };
};

/**
 * Tests whether the last evidence of activity is older than the job class cap.
 *
 * WHY: the creation time bounds uncertainty when the worker never sent a heartbeat.
 *
 * @param {string} dir - The job folder.
 * @param {JobObservation} job - The job with its creation time.
 * @param {number} classCapMs - The maximum run age.
 * @param {number} nowMs - The observation time.
 * @returns {boolean} Whether the uncertainty has expired.
 */
const pastClassCap = (dir, job, classCapMs, nowMs) =>
  nowMs - (heartbeatMs(dir) ?? job.records.createdMs) > classCapMs;

/**
 * Distinguishes an unidentified run from a job with no run left.
 *
 * WHY: the worker claims the job before starting agy. A damaged record after that point can
 * conceal a run until the class cap, even after a drain if the drain names a survivor.
 *
 * @param {string} dir - The job folder.
 * @param {JobObservation} job - The job and retained run identity.
 * @param {ReturnType<typeof drainFacts>} drain - The end and survivor evidence.
 * @param {number} classCapMs - The maximum run age.
 * @param {number} nowMs - The observation time.
 * @returns {boolean} Whether the live entry and leases must wait for an identity.
 */
const unknownRun = (dir, job, drain, classCapMs, nowMs) => {
  if (pastClassCap(dir, job, classCapMs, nowMs)) return false;
  if (drain.unknown) return true;
  if (job.runRecord) return false;
  if (drain.named) return true;
  if (drain.done) return false;
  if (pidAlive(job.agyPid)) return true;
  return job.claim !== undefined && (job.ledger === null || !job.records.state);
};

/**
 * Stops a verified agy survivor and checks whether it still needs the live entry.
 *
 * WHY: a successful signal is insufficient evidence that the survivor ended.
 *
 * @param {string} dir - The job folder.
 * @param {string} reaperId - The reaper id.
 * @param {import('./supervision.mjs').Bounds} limits - The job bounds.
 * @param {RunLook['runRecord']} runRecord - The retained identity and local log path.
 * @returns {Promise<boolean>} Whether the survivor is gone.
 * @throws {Error} When an attempt cannot be written.
 */
const stopSurvivor = async (dir, reaperId, limits, runRecord) => {
  const agy = await checkAgy(runRecord);
  if (agy.status !== 'verified') return agy.status === 'gone';
  await deliverRecordedStop(runRecord, agy.identity, limits, (report) =>
    createReapAttempt(dir, { jobId: runRecord.jobId, reaperId, target: 'agy', failureClass: null, signals: report.signals, failures: report.failures, at: iso() }),
  );
  return (await checkAgy(runRecord)).status === 'gone';
};

/**
 * Finishes containment and removes transient copies for a closed job.
 *
 * WHY: a foreign log path protects the whole folder. An unidentified run still needs another
 * pass, but the copies of sent text and raw logs need not wait for that pass.
 *
 * @param {string} dir - The job folder.
 * @param {string} reaperId - The reaper id.
 * @param {JobObservation} job - The final observation.
 * @param {import('./supervision.mjs').Bounds} limits - The job bounds.
 * @param {RunLook | null} earlier - The census before the worker kill.
 * @returns {Promise<boolean>} Whether containment permits removing the live entry.
 * @throws {Error} When containment or copy removal fails.
 */
const finishRun = async (dir, reaperId, job, limits, earlier) => {
  const { records, runRecord } = job;
  const drain = drainFacts(dir);
  const agy = await checkAgy(runRecord);
  if (logPathMismatch(agy)) return false;
  if (unknownRun(dir, job, drain, limits.classCapMs, Date.now())) {
    removeRunCopies(dir, job.view.kind);
    return false;
  }
  if (!drain.done) {
    const look = await lookAtRun(job, agy);
    if (!(await stopRecordedRun(dir, records.id, reaperId, limits, look, earlier)).done) return false;
  }
  removeRunCopies(dir, job.view.kind);
  const final = drainFacts(dir);
  if (unknownRun(dir, job, final, limits.classCapMs, Date.now())) return false;
  return !final.named || stopSurvivor(dir, reaperId, limits, runRecord);
};

/**
 * Checks a newly observed worker and takes over only after confirming a wedge.
 *
 * WHY: uncertain identity or a healthy worker precludes closing or cleaning up the job.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} dir - The job folder.
 * @param {JobObservation} job - The read naming this worker.
 * @param {import('./supervision.mjs').Bounds} limits - The job bounds.
 * @param {Set<string>} retried - Files that received a delayed read.
 * @returns {Promise<{job: JobObservation, takeover?: Awaited<ReturnType<typeof takeOverWedged>>} | null>} Evidence for the next read, or null to leave the worker alone.
 */
const handleWorker = async (stateRoot, dir, job, limits, retried) => {
  const worker = await checkWorker(stateRoot, job);
  if (worker.status === 'unknown') return null;
  if (worker.status === 'gone') return { job };
  const confirmed = await confirmWedged(dir, job, limits, retried);
  if (!confirmed) return null;
  const takeover = await takeOverWedged(confirmed.job, worker.identity, confirmed.wedged, limits);
  return { job: confirmed.job, takeover };
};

/**
 * Closes the job and decides whether containment permits releasing its live entry.
 *
 * WHY: an unreadable claim can hide the only worker pid until the class cap.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} dir - The job folder.
 * @param {string} reaperId - The reaper id.
 * @param {JobObservation} job - The final evidence of this handling.
 * @param {import('./supervision.mjs').Bounds} limits - The job bounds.
 * @param {Awaited<ReturnType<typeof takeOverWedged>> | null} takeover - The worker stop, if any.
 * @returns {Promise<void>}
 * @throws {Error} When a record or cleanup operation fails.
 */
const finishJob = async (stateRoot, dir, reaperId, job, limits, takeover) => {
  if (job.workerPid === null && job.claim === null && !pastClassCap(dir, job, limits.classCapMs, Date.now())) return;
  if (!closeJob(dir, reaperId, job, takeover)) return;
  // WHY: after a refused kill the worker can still write, so cleanup waits for a later pass.
  if (takeover && !takeover.signal.sent && !takeover.ended) return;
  const done = await finishRun(dir, reaperId, job, limits, takeover?.earlier ?? null);
  if (done && (!takeover || takeover.ended)) removeLive(stateRoot, job.records.id);
};

/**
 * Handles a job until a worker needs protection or the closing evidence is complete.
 *
 * INVARIANT: within one handling each repeat consumes a distinct positive integer pid,
 * the single initial read without a pid, or a delayed retry for at least one new file.
 * WHY: a worker or its outcome can appear during any check, including signal delivery.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} jobId - The job id.
 * @param {string} reaperId - The reaper id.
 * @returns {Promise<void>}
 * @throws {Error} When a job record or cleanup operation fails.
 */
const reapJob = async (stateRoot, workspaceKey, jobId, reaperId) => {
  const dir = jobDirOf(stateRoot, workspaceKey, jobId);
  if (!plainFolder(dir)) {
    if (!(await workerOfGoneJob(stateRoot, jobId))) removeLive(stateRoot, jobId);
    return;
  }
  const checked = new Set();
  const retried = new Set();
  let takeover = null;
  let prior;
  for (;;) {
    const job = observeJob(dir, jobId, prior);
    const limits = boundsInForce(job.records.request);
    const pid = job.workerPid;
    if (pid !== null && !checked.has(pid)) {
      checked.add(pid);
      const handled = await handleWorker(stateRoot, dir, job, limits, retried);
      if (!handled) return;
      prior = handled.job;
      takeover = handled.takeover ?? takeover;
      continue;
    }
    const first = !prior;
    prior = job;
    if (first) continue;
    const waitMs = retryDelay(job, retried, limits);
    if (waitMs === null) return finishJob(stateRoot, dir, reaperId, job, limits, takeover);
    await delay(waitMs);
  }
};

// WHY: copies of sent text leave a gate or seed job folder at its terminal state; a worker that died before its last step never removed them.
const SENT_TEXT = Object.freeze({ gate: ['message.txt', 'prompt.ndjson', 'context'], seed: ['handoff.txt', 'prompt.ndjson'] });

/**
 * Removes what a job folder keeps only while its run lives: the raw agy logs after their masked copies, and the copies of sent text of a gate or seed job.
 *
 * Each removal skips what is gone already, so a job whose worker removed them stays unchanged.
 *
 * @param {string} dir - The job folder.
 * @param {string | undefined} kind - The job kind.
 */
const removeRunCopies = (dir, kind) => {
  if (redactLogs.ACTIVE) redactLogs.maskLogCopies(dir, { prefix: 'reap-', homePrefix: process.env.HOME ?? process.env.USERPROFILE ?? null });
  (SENT_TEXT[kind] ?? []).forEach((name) => rmSync(join(dir, name), { recursive: true, force: true }));
};

/**
 * Tells whether a worker of a job whose folder is gone still lives, by the command lines that name the job.
 *
 * Only processes that run the same Node.js command as the reaper can be workers, so the check reads
 * the command lines of those processes alone.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} jobId - The job id.
 * @returns {Promise<boolean>} True when a process names the worker of the job.
 */
const workerOfGoneJob = async (stateRoot, jobId) => {
  const own = await readIdentity(process.pid, { reads: IDENTITY_READS });
  // WHY: without its own command name the check cannot tell which processes may be workers, so the entry stays.
  if (own.status !== 'live') return true;
  const snapshot = await census(process.platform);
  if (snapshot.error) return true;
  const nodes = snapshot.entries.filter((entry) => entry.identity.command === own.identity.command && entry.identity.pid !== process.pid);
  const lines = await Promise.all(nodes.map((entry) => commandLine(entry.identity.pid)));
  return lines.some((line) => namesWorker(line, { stateRoot, jobId }));
};

/**
 * Collects the process and run facts needed to reclaim a lease.
 *
 * WHY: uncertainty that keeps a live entry must also protect the job's slots and conversation.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {import('./state-leases.mjs').LeaseRecord} record - The lease holder.
 * @param {number} nowMs - The observation time.
 * @returns {Promise<import('./concurrency.mjs').HolderFacts>} The evidence for lease reclamation.
 */
const holderFacts = async (stateRoot, record, nowMs) => {
  // WHY: a failed read counts as a living holder so no pass takes a lease from a holder that may live.
  const holderAlive = identityVerdict(await readIdentity(record.holder.pid, { reads: IDENTITY_READS }), record.holder) !== 'gone';
  const base = { holderAlive, jobTerminal: null, liveEntry: null, agySurvivor: null, agyUnknown: false, ageMs: nowMs - (Date.parse(record.takenAt) || 0) };
  if (!record.jobId || !isJobId(record.jobId)) return base;
  const dir = jobDirOf(stateRoot, record.workspaceKey, record.jobId);
  const job = plainFolder(dir) ? observeJob(dir, record.jobId) : null;
  const terminal = !job || job.terminal;
  const liveEntry = hasLive(stateRoot, record.jobId);
  const conversation = record.name.startsWith('conversation-');
  const drain = job && drainFacts(dir);
  // WHY: a run with a foreign log path keeps its leases through its live entry.
  const protect = !holderAlive && terminal && liveEntry && job !== null;
  const agy = protect || (conversation && drain?.named) ? await checkAgy(job.runRecord) : GONE;
  return {
    ...base,
    jobTerminal: terminal,
    liveEntry,
    agySurvivor: conversation ? Boolean(drain?.named && agy.status !== 'gone' && !logPathMismatch(agy)) : null,
    agyUnknown: Boolean(protect && (agy.status === 'unknown' || unknownRun(dir, job, drain, boundsInForce(job.records.request).classCapMs, nowMs))),
  };
};

/**
 * Reclaims the stale leases of a workspace and the stale run slots that its jobs held.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @returns {Promise<string[]>} The names of the reclaimed leases.
 */
const reclaimStaleLeases = async (stateRoot, workspaceKey) => {
  const leases = [...listLeases(stateRoot, workspaceKey), ...listLeases(stateRoot, null).filter((lease) => lease.record?.workspaceKey === workspaceKey)];
  const nowMs = Date.now();
  const judged = await Promise.all(
    leases
      .filter(({ resource, record }) => record && resource.kind !== 'reaper')
      .map(async ({ resource, record }) => ({ resource, record, stale: staleHolder({ name: record.name, workspaceKey, holder: record }, await holderFacts(stateRoot, record, nowMs)) })),
  );
  return judged.filter(({ resource, record, stale }) => stale && reclaimLease(stateRoot, resource, record)).map(({ record }) => record.name);
};

const reaperResource = (workspaceKey) => ({ kind: 'reaper', workspaceKey, key: null });

/**
 * Takes the reaper lease of a workspace, replacing a lease older than the stale age.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {object} holder - The holder fields of the lease.
 * @param {import('./supervision.mjs').Bounds} limits - The reaper bounds.
 * @returns {boolean} True when this reaper holds the lease.
 */
const takeReaperLease = (stateRoot, workspaceKey, holder, limits) => {
  const resource = reaperResource(workspaceKey);
  const first = takeLease(stateRoot, resource, holder);
  if (first.taken) return true;
  const existing = first.record;
  if (!existing) return false;
  const stale = staleHolder({ name: 'reaper', workspaceKey, holder: existing }, { holderAlive: true, jobTerminal: null, liveEntry: null, agySurvivor: null, ageMs: Date.now() - (Date.parse(existing.takenAt) || 0), staleAfterMs: limits.reaper.leaseStaleMs });
  return stale && reclaimLease(stateRoot, resource, existing) && takeLease(stateRoot, resource, holder).taken;
};

/**
 * Runs one pass under the reaper lease: the requested and live jobs of the workspace, the requests that arrive meanwhile, then the stale leases.
 *
 * WHY: a repeated handling starts without the evidence of the first, so only jobs with
 * a live entry may repeat. A request during a handling waits for it to finish to avoid
 * overlapping stops. Lease renewal protects long stops even past the request deadline.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string | null} jobId - The job to reap first, or null.
 * @param {string} reaperId - The reaper id.
 * @param {import('./supervision.mjs').Bounds} limits - The reaper bounds.
 * @param {() => void} renew - Renews the reaper lease.
 * @returns {Promise<void>}
 * @throws {Error} When request processing or lease maintenance fails.
 */
const pass = async (stateRoot, workspaceKey, jobId, reaperId, limits, renew) => {
  const deadline = Date.now() + limits.reaper.passMs;
  const inFlight = new Map();
  const again = new Set();
  const served = new Set();
  const serve = (id) => {
    if (!id) return;
    if (served.has(id) && !hasLive(stateRoot, id)) return;
    if (inFlight.has(id)) {
      again.add(id);
      return;
    }
    const handled = reapJob(stateRoot, workspaceKey, id, reaperId)
      .catch((error) => {
        process.stderr.write(`reaper: job ${id}: ${error.message}\n`);
      })
      .finally(() => {
        served.add(id);
        inFlight.delete(id);
        if (again.delete(id)) serve(id);
      });
    inFlight.set(id, handled);
  };
  const scan = () => listLive(stateRoot).entries.filter((entry) => entry.workspaceKey === workspaceKey).forEach((entry) => serve(entry.jobId));
  const readRequests = () =>
    listReapRequests(stateRoot, workspaceKey).forEach((request) => {
      if (request.jobId) serve(request.jobId);
      else scan();
      removeReapRequest(stateRoot, workspaceKey, request.id);
    });
  serve(jobId);
  scan();
  readRequests();
  // INVARIANT: until the pass bound, unrelated jobs can start while a stop runs, but two handlings of one job never overlap.
  while (inFlight.size > 0) {
    await Promise.race([Promise.all([...inFlight.values()]), delay(limits.reaper.requestPollMs)]);
    renew();
    if (Date.now() < deadline) readRequests();
  }
  await reclaimStaleLeases(stateRoot, workspaceKey);
};

/**
 * Runs the reaper of one workspace under its lease: stops recorded runs, writes terminal records, reclaims stale leases and prunes live entries.
 *
 * The holder keeps the lease until its stops end. After it releases the lease it reads the
 * requests once more and takes the lease again when one remains, so a request that arrives during
 * the release still gets a pass.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string | null} jobId - The job to reap first, or null.
 * @returns {Promise<number>} The exit status of the reaper process.
 */
export const reapWorkspace = async (stateRoot, workspaceKey, jobId) => {
  const limits = boundsInForce(undefined);
  const own = await readIdentity(process.pid, { reads: IDENTITY_READS });
  if (own.status !== 'live') return 1;
  const reaperId = `reaper-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const holder = { jobId: null, reaperId, sessionId: null, workspaceKey, holder: { pid: own.identity.pid, startedAt: own.identity.startedAt, command: own.identity.command } };
  const renew = () => renewLease(stateRoot, reaperResource(workspaceKey), holder.holder);
  const run = async (first) => {
    if (!takeReaperLease(stateRoot, workspaceKey, holder, limits)) return 0;
    try {
      // WHY: a ticket stays for the ticket retention after its expiry, so a reader still names a consumed or revoked ticket.
      pruneTickets(stateRoot, workspaceKey, new Date(Date.now() - bounds('task', 'task-write').ticket.retentionMs).toISOString());
      await pass(stateRoot, workspaceKey, first, reaperId, limits, renew);
    } finally {
      releaseLease(stateRoot, reaperResource(workspaceKey), holder.holder);
    }
    return listReapRequests(stateRoot, workspaceKey).length > 0 ? run(null) : 0;
  };
  return run(jobId);
};
