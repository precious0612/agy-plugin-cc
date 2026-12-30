// SPDX-License-Identifier: Apache-2.0
/** @file Stops the runs of dead and wedged workers after identity and provenance checks, and writes their missing terminal records. */

import { randomBytes } from 'node:crypto';
import { lstatSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import * as backend from './backend.mjs';
import { staleHolder } from './concurrency.mjs';
import { COMPANION_ENTRY } from './handlers/cli-contract.mjs';
import { jobView, reapDecision } from './job-control.mjs';
import { census, censusEntry, commandLine, killTreeIfSame, pidAlive, readIdentity, signalGroupIfSame, spawnDetached } from './process.mjs';
import * as redactLogs from './redact-logs.mjs';
import { createReapAttempt, readDrain, readLedger, writeDrain } from './state-containment.mjs';
import { listLeases, readLease, reclaimLease, releaseLease, renewLease, takeLease } from './state-leases.mjs';
import { pruneTickets } from './state-tickets.mjs';
import { addReapRequest, hasLive, isWorkspaceKey, listLive, listReapRequests, removeLive, removeReapRequest } from './state-live.mjs';
import { SCHEMA_VERSION, checkStateRootArgument, createExclusive, exists, isJobId, openRoot, readJobRecords, readRecord } from './state.mjs';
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
 * Gives the heartbeat age of a job, counting a heartbeat still missing after the acknowledgment deadline as infinitely old.
 *
 * @param {string} dir - The job folder.
 * @param {import('./job-control.mjs').LaunchRecord | undefined} launch - The launch record.
 * @param {number} nowMs - The clock.
 * @returns {number} The age in milliseconds; 0 for a missing heartbeat before the deadline.
 */
const heartbeatAge = (dir, launch, nowMs) => {
  const beat = heartbeatMs(dir);
  if (beat !== null) return nowMs - beat;
  const deadline = Date.parse(launch?.ackDeadline ?? '');
  return Number.isFinite(deadline) && nowMs > deadline ? Infinity : 0;
};

const cancelUnacknowledged = (records, limits, nowMs) =>
  Boolean(records.cancel) && !records.state?.cancelAcknowledgedAt && nowMs - (Date.parse(records.cancel.requestedAt ?? '') || 0) >= limits.cancelAckMs;

/**
 * Judges whether a live entry needs the reaper based on the job folder, worker pid, heartbeat and acknowledgment.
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
  return heartbeatAge(dir, records.launch, nowMs) > limits.heartbeatStaleMs || cancelUnacknowledged(records, limits, nowMs);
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

const workerRecordOf = (records) => {
  const pid = records.launch?.workerPid ?? records.state?.worker?.pid ?? null;
  const worker = records.state?.worker;
  return { pid, identity: worker && worker.pid === pid && worker.startedAt && worker.command ? { pid, startedAt: worker.startedAt, command: worker.command } : null };
};

/**
 * The result of a check of a recorded process: verified with its identity, gone, or unknown after a failed read or provenance check.
 *
 * @typedef {{status: 'verified', identity: import('./process.mjs').ProcessIdentity} | {status: 'gone'} | {status: 'unknown', reason?: 'log_path_mismatch'}} ProcessCheck
 */

/**
 * Reads whether the recorded worker of a job lives, by its process identity and its job.
 *
 * A worker whose reads fail or contradict each other is unknown, not gone, so no pass writes a
 * terminal record or stops a run on such a read.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} jobId - The job id.
 * @param {import('./job-control.mjs').JobRecords} records - The job records.
 * @returns {Promise<ProcessCheck>} The verified worker; gone for a gone or reused pid; unknown in every other case.
 */
const checkWorker = async (stateRoot, jobId, records) => {
  const { pid, identity: recorded } = workerRecordOf(records);
  if (pid === null) return GONE;
  const read = await readIdentity(pid, { reads: IDENTITY_READS });
  const live = read.status === 'live';
  const line = live ? await commandLine(pid) : null;
  if (isDefunct(line)) return GONE;
  const spawnedAtMs = Date.parse(records.launch?.spawnedAt ?? '');
  const facts = {
    read,
    recorded,
    commandLine: line,
    startedAtMs: live && !recorded ? ((await censusEntry(pid))?.startedAtMs ?? null) : null,
    spawnedAtMs: Number.isFinite(spawnedAtMs) ? spawnedAtMs : null,
  };
  const verdict = workerVerdict(facts, { stateRoot, jobId });
  if (verdict !== 'verified') return verdict === 'gone' ? GONE : UNKNOWN;
  const { startedAt, command } = read.identity;
  return { status: 'verified', identity: { pid, startedAt, command } };
};

/**
 * Confirms a wedged worker: a cancel without acknowledgment 5 s after the cancel record, or a stale heartbeat at two reads apart.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @returns {Promise<'cancel' | 'heartbeat' | null>} Why the worker counts as wedged, or null for a healthy worker.
 */
const confirmWedged = async (dir, jobId, limits) => {
  const first = readJobRecords(dir, jobId);
  if (first.cancel && !first.state?.cancelAcknowledgedAt) {
    const waitMs = (Date.parse(first.cancel.requestedAt ?? '') || 0) + limits.cancelAckMs - Date.now();
    if (waitMs > 0) await delay(waitMs);
    // WHY: the acknowledgment is re-read right before the takeover, so a worker that acknowledges late keeps its run.
    if (!readRecord(join(dir, 'state.json'))?.cancelAcknowledgedAt) return 'cancel';
  }
  if (heartbeatAge(dir, first.launch, Date.now()) <= limits.heartbeatStaleMs) return null;
  await delay(limits.wedgeRereadMs);
  return heartbeatAge(dir, readRecord(join(dir, 'launch.json')), Date.now()) > limits.heartbeatStaleMs ? 'heartbeat' : null;
};

const killProcessGroup = async (member) => {
  const sent = process.platform === 'win32' ? await killTreeIfSame(member) : await signalGroupIfSame(member, 'SIGKILL');
  return { signal: process.platform === 'win32' ? 'taskkill' : 'SIGKILL', at: iso(), target: process.platform === 'win32' ? 'tree' : 'group', pid: member.pid, pgid: sent.pgid ?? null, sent: sent.sent, reason: sent.reason };
};

const runRecordOf = (state, dir, jobId) => {
  const agy = state?.agy;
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
 * Waits until a process ends or a bound passes.
 *
 * A failed read counts as a living process, so the wait ends early only on a read that shows the
 * process gone.
 *
 * @param {import('./process.mjs').ProcessIdentity} member - The identity of the process.
 * @param {number} boundMs - The bound.
 * @returns {Promise<boolean>} True when a read showed the process gone.
 */
const waitGone = async (member, boundMs) => {
  const deadline = Date.now() + boundMs;
  const gone = async () => identityVerdict(await readIdentity(member.pid), member) === 'gone';
  while (!(await gone()) && Date.now() < deadline) await delay(POLL_MS);
  return gone();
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
 * The census comes before the first signal, while agy still parents its descendants.
 *
 * @param {string} dir - The job folder.
 * @param {RunLook['runRecord']} runRecord - The recorded run, or null without one.
 * @param {ProcessCheck} agy - The check of the recorded agy process.
 * @returns {Promise<RunLook>} The look.
 */
const lookAtRun = async (dir, runRecord, agy) => {
  const at = iso();
  const verified = agy.status === 'verified' ? [agy.identity] : [];
  const before = await census(process.platform);
  const ledgerPlan = containmentPlan(readLedger(dir), before, verified);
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
 * Stops the recorded run of a job whose worker is gone, and contains the descendants that the reaper's own census ties to the verified agy process.
 *
 * A ledger entry that no verified agy process explains stays unverified and receives no signal. An
 * agy process whose identity cannot be read receives no signal and counts as a survivor. Each
 * attempt writes `reap-attempt-<n>.json`; a successful attempt, or the last allowed one, writes
 * `reap-drain.json`.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @param {string} reaperId - The reaper id.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @param {RunLook} look - The check and census for this attempt.
 * @param {RunLook | null} [earlier] - The look before a kill of the worker, whose ties count beside the ties of this attempt; null without such a kill.
 * @returns {Promise<{done: boolean, survivors: object[]}>} Whether containment ended, with the survivors.
 */
const stopRecordedRun = async (dir, jobId, reaperId, limits, look, earlier = null) => {
  const { at, runRecord, agy } = look;
  // WHY: a kill that ended agy before this look, as the tree kill of a wedged worker on Windows does, leaves the ties that the earlier look recorded.
  const targets = earlier ? mergeTargets(look.targets, earlier.targets) : look.targets;
  const unverified = look.ledgerPlan.unverified.filter((entry) => !targets.some((target) => sameIdentity(target.identity, entry.identity)));
  const reports = agy.status === 'verified' ? await deliverRecordedStop(runRecord, agy.identity, limits) : [];
  const contained = await containTargets(targets, limits);
  const agyAfter = agy.status === 'gone' ? 'gone' : identityVerdict(await readIdentity(runRecord.pid, { reads: IDENTITY_READS }), runRecord);
  const agySurvivors = agyAfter === 'gone' ? [] : [{ identity: recordedIdentityOf(runRecord), parentPid: 0, pgid: runRecord.pgid, origin: 'agy', firstSeenAt: at, openStep: null }];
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

const reapRecordOf = (records, decision, evidence) => ({ schemaVersion: SCHEMA_VERSION, state: decision.state, failureClass: decision.failureClass, at: iso(), evidence });

/**
 * Stops a wedged worker after its checks: `reap.json` before the kill, or `reap-attempt-<n>.json` with `worker_unresponsive` after `result.json`.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @param {import('./process.mjs').ProcessIdentity} worker - The verified worker.
 * @param {'cancel' | 'heartbeat'} reason - Why the worker counts as wedged.
 * @param {string} reaperId - The reaper id.
 * @returns {Promise<boolean>} Whether the kill went out.
 */
const stopWedgedWorker = async (dir, jobId, worker, reason, reaperId) => {
  const records = readJobRecords(dir, jobId);
  const evidence = { workerPid: worker.pid, wedged: reason, reaperId };
  if (records.result) {
    const killed = await killProcessGroup(worker);
    createReapAttempt(dir, { jobId, reaperId, target: 'worker', failureClass: 'worker_unresponsive', signals: [killed], failures: killed.sent ? [] : [{ check: 'signal', pid: worker.pid, reason: killed.reason }], at: iso() });
    return killed.sent;
  }
  if (!jobView(records).terminal) {
    const running = records.state?.state === 'running';
    const decision = records.cancel
      ? { state: 'cancelled', failureClass: null }
      : { state: 'failed', failureClass: running ? 'worker_unresponsive' : 'launch_failed' };
    createExclusive(join(dir, 'reap.json'), reapRecordOf(records, decision, evidence));
  }
  return (await killProcessGroup(worker)).sent;
};

/**
 * Checks the recorded agy process of a job whose worker drain or reaper drain names it as a survivor.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @returns {Promise<ProcessCheck | null>} The check of a survivor that is verified or unknown; null when no drain names one or the process is gone.
 */
const recordedAgySurvivor = async (dir, jobId) => {
  // WHY: the worker drain and the reaper drain each name a surviving agy process; either keeps the live entry and the conversation lease while that process may live.
  const named = ['worker', 'reaper'].some((owner) => readDrain(dir, owner)?.survivors?.some((entry) => entry.origin === 'agy'));
  if (!named) return null;
  const checked = await checkAgy(runRecordOf(readRecord(join(dir, 'state.json')), dir, jobId));
  return checked.status === 'gone' ? null : checked;
};

/**
 * Stops a verified agy process that a drain names as a survivor, with one attempt record per step.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @param {string} reaperId - The reaper id.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @param {import('./process.mjs').ProcessIdentity} agy - The verified agy process.
 * @returns {Promise<void>} Settles after the last step.
 */
const stopSurvivor = async (dir, jobId, reaperId, limits, agy) => {
  const runRecord = runRecordOf(readRecord(join(dir, 'state.json')), dir, jobId);
  await deliverRecordedStop(runRecord, agy, limits, (report) =>
    createReapAttempt(dir, { jobId, reaperId, target: 'agy', failureClass: null, signals: report.signals, failures: report.failures, at: iso() }),
  );
};

/**
 * Confirms a wedged worker and stops it after a look at its run.
 *
 * On Windows the tree kill of the worker also ends agy, so the look records the ties to the
 * verified agy process before the kill. A worker that no kill reached can still write, so its job
 * waits for the next pass unless a read shows the worker gone.
 *
 * @param {string} dir - The job folder.
 * @param {string} jobId - The job id.
 * @param {import('./process.mjs').ProcessIdentity} worker - The verified worker.
 * @param {import('./supervision.mjs').Bounds} limits - The bounds of the job class.
 * @param {string} reaperId - The reaper id.
 * @returns {Promise<{earlier: RunLook} | null>} The look before the kill, or null for a healthy worker and for one that may still run.
 */
const takeOverWedged = async (dir, jobId, worker, limits, reaperId) => {
  const wedged = await confirmWedged(dir, jobId, limits);
  if (!wedged) return null;
  const runRecord = runRecordOf(readRecord(join(dir, 'state.json')), dir, jobId);
  const earlier = await lookAtRun(dir, runRecord, await checkAgy(runRecord));
  const killed = await stopWedgedWorker(dir, jobId, worker, wedged, reaperId);
  // WHY: a killed worker runs no further code even while its entry stays in the process table, so only an undelivered kill needs a read.
  return killed || (await waitGone(worker, limits.descendantGraceMs)) ? { earlier } : null;
};

/**
 * Handles one job of the workspace: a wedged or dead worker, the stop of its recorded run, a surviving agy process and the removal of its live entry.
 *
 * A worker whose reads fail stays untouched until a later pass reads it. A run with another log
 * file keeps its live entry and copies until a later pass. Once the worker is gone and containment
 * ended, the raw logs and copies of sent text leave the job folder.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} jobId - The job id.
 * @param {string} reaperId - The reaper id.
 * @returns {Promise<void>} Settles when the job needs nothing more from this pass.
 */
const reapJob = async (stateRoot, workspaceKey, jobId, reaperId) => {
  const dir = jobDirOf(stateRoot, workspaceKey, jobId);
  if (!plainFolder(dir)) {
    if (!(await workerOfGoneJob(stateRoot, jobId))) removeLive(stateRoot, jobId);
    return;
  }
  const initial = readJobRecords(dir, jobId);
  const limits = boundsInForce(initial.request);
  const worker = await checkWorker(stateRoot, jobId, initial);
  if (worker.status === 'unknown') return;
  const takeover = worker.status === 'verified' ? await takeOverWedged(dir, jobId, worker.identity, limits, reaperId) : { earlier: null };
  if (!takeover) return;
  const records = readJobRecords(dir, jobId);
  const view = jobView(records);
  if (!view.terminal) {
    const decision = reapDecision(view, { workerAlive: false, cancelRequested: Boolean(records.cancel), ageMs: Date.now() - records.createdMs });
    if (!decision) return;
    createExclusive(join(dir, 'reap.json'), reapRecordOf(records, decision, { workerPid: view.workerPid, workerAlive: false, reaperId }));
  }
  const runRecord = runRecordOf(records.state, dir, jobId);
  const agy = await checkAgy(runRecord);
  if (logPathMismatch(agy)) return;
  const ownerDone = exists(join(dir, 'drain.json')) || exists(join(dir, 'reap-drain.json'));
  if (!ownerDone) {
    const look = await lookAtRun(dir, runRecord, agy);
    if (!(await stopRecordedRun(dir, jobId, reaperId, limits, look, takeover.earlier)).done) return;
  }
  removeRunCopies(dir, records.request?.kind);
  const survivor = await recordedAgySurvivor(dir, jobId);
  if (survivor?.status === 'verified') await stopSurvivor(dir, jobId, reaperId, limits, survivor.identity);
  if (survivor && (await recordedAgySurvivor(dir, jobId))) return;
  removeLive(stateRoot, jobId);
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

const holderFacts = async (stateRoot, record, nowMs) => {
  // WHY: a failed read counts as a living holder, so no pass reclaims the lease of a holder that may live.
  const holderAlive = identityVerdict(await readIdentity(record.holder.pid, { reads: IDENTITY_READS }), record.holder) !== 'gone';
  const base = { holderAlive, jobTerminal: null, liveEntry: null, agySurvivor: null, agyUnknown: false, ageMs: nowMs - (Date.parse(record.takenAt) || 0) };
  if (!record.jobId || !isJobId(record.jobId)) return base;
  const dir = jobDirOf(stateRoot, record.workspaceKey, record.jobId);
  const records = plainFolder(dir) ? readJobRecords(dir, record.jobId) : null;
  const terminal = records === null || jobView(records).terminal;
  const liveEntry = hasLive(stateRoot, record.jobId);
  const conversation = record.name.startsWith('conversation-');
  const agyUnknown = !holderAlive && terminal && liveEntry && records !== null && (await checkAgy(runRecordOf(records.state, dir, record.jobId))).status === 'unknown';
  const survivor = conversation && records && !agyUnknown ? await recordedAgySurvivor(dir, record.jobId) : null;
  return {
    ...base,
    jobTerminal: terminal,
    liveEntry,
    // WHY: a mismatched run keeps leases through its live entry, even when a drain names it as a survivor.
    agySurvivor: conversation ? survivor !== null && !logPathMismatch(survivor) : null,
    agyUnknown,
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
 * Until the pass bound, the pass serves each request at once, beside the stops in progress. A
 * request for a job whose handling runs makes the pass handle that job once more after it settles,
 * so two stops of one job never overlap and no request goes unserved. After the bound, new requests
 * stay for the next pass. The pass ends when its stops end, and it renews the reaper lease while
 * they run, so no other reaper judges the lease stale.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string | null} jobId - The job to reap first, or null.
 * @param {string} reaperId - The reaper id.
 * @param {import('./supervision.mjs').Bounds} limits - The reaper bounds.
 * @param {() => void} renew - Renews the reaper lease.
 * @returns {Promise<void>} Settles when every handling of the pass settled.
 */
const pass = async (stateRoot, workspaceKey, jobId, reaperId, limits, renew) => {
  const deadline = Date.now() + limits.reaper.passMs;
  const inFlight = new Map();
  const again = new Set();
  const serve = (id) => {
    if (!id) return;
    if (inFlight.has(id)) {
      again.add(id);
      return;
    }
    const handled = reapJob(stateRoot, workspaceKey, id, reaperId)
      .catch((error) => {
        process.stderr.write(`reaper: job ${id}: ${error.message}\n`);
      })
      .finally(() => {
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
  // INVARIANT: a request that arrives while a stop runs is served at once, beside that stop, until the pass bound.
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
