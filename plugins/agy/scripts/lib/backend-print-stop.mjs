// SPDX-License-Identifier: Apache-2.0
/** @file Stops print-mode runs: a live run by method, and a recorded run of a gone worker after identity and provenance checks. */

import process from 'node:process';
import { commandLine, identity, killTreeIfSame, signalGroupIfSame } from './process.mjs';
import { sameIdentity } from './supervision.mjs';

/**
 * The recorded identity of a run, as `state.json` and the ledger hold it.
 *
 * `pid`, `startedAt` and `command` form the process identity of agy that the adapter reads after
 * the spawn. The provenance predicate matches `logPath` against the `--log-file` value of a live
 * process, so no other module reads agy argv.
 *
 * @typedef {object} RunRecord
 * @property {number} pid - The agy pid.
 * @property {number | null} pgid - The agy process group on POSIX.
 * @property {string} startedAt - The start time that the identity check compares, in the text form of the platform source.
 * @property {string} command - The command name that the identity check compares.
 * @property {string} jobId - The job whose run it is.
 * @property {string} [logPath] - The `--log-file` path of the run, which the provenance predicate matches.
 * @property {string} [transport] - The transport of the run; print mode when absent.
 */

/**
 * One stop method of the port, in the order of the stop sequence.
 *
 * Print mode offers interrupt, terminate and kill on POSIX and kill only on Windows; it offers no
 * protocol method.
 *
 * @typedef {'protocol' | 'interrupt' | 'terminate' | 'kill'} StopMethod
 */

/**
 * One signal of a stop sequence or of containment, as the drain reports list it.
 *
 * The walking-skeleton drain fills `signal` and `at` only; the other fields join with the stop
 * sequence and containment.
 *
 * @typedef {object} SignalRecord
 * @property {string} signal - The signal name, or `taskkill` for a tree kill.
 * @property {string} at - When the signal went out, in ISO 8601.
 * @property {'leader' | 'group' | 'tree' | 'process'} [target] - What the signal reached.
 * @property {number} [pid] - The process that the identity check matched.
 * @property {number | null} [pgid] - The signalled group on POSIX.
 * @property {boolean} [sent] - Whether the signal went out after the identity check.
 * @property {string | null} [reason] - Why the signal did not go out, such as a changed identity.
 */

/**
 * The report of a stop of a recorded run.
 *
 * @typedef {object} StopReport
 * @property {SignalRecord[]} signals - The signals sent with their times.
 * @property {{check: 'identity' | 'provenance' | 'signal', pid: number, reason: string}[]} failures - The checks and signals that failed.
 */

/**
 * The target and signal of one stop method of a live run, as the run handle of print mode delivers it.
 *
 * @typedef {object} Delivery
 * @property {'leader' | 'group' | 'tree'} target - agy's own process, agy's process group or agy's process tree.
 * @property {NodeJS.Signals | null} signal - The POSIX signal, or null for a tree kill.
 */

const POSIX_DELIVERIES = Object.freeze({
  interrupt: { target: 'group', signal: 'SIGINT' },
  'interrupt-leader': { target: 'leader', signal: 'SIGINT' },
  terminate: { target: 'group', signal: 'SIGTERM' },
  kill: { target: 'group', signal: 'SIGKILL' },
});
// WHY: Windows offers no graceful signal to a console process tree, so print mode offers only the tree kill there.
const WINDOWS_DELIVERIES = Object.freeze({ kill: { target: 'tree', signal: null } });
const RECORDED_SIGNALS = Object.freeze({ interrupt: 'SIGINT', terminate: 'SIGTERM', kill: 'SIGKILL' });

/**
 * Maps a stop method to what print mode delivers on a platform.
 *
 * @param {string} method - The stop method: protocol, interrupt, interrupt-leader, terminate or kill.
 * @param {string} platform - The platform of the worker.
 * @returns {Delivery | null} The delivery, or null when print mode offers no such method there.
 */
export const deliveryOf = (method, platform) => (platform === 'win32' ? WINDOWS_DELIVERIES : POSIX_DELIVERIES)[method] ?? null;

/**
 * Stops a live run by one method of the stop plan.
 *
 * The method `interrupt-leader` reaches agy's own process only, which the startup stop needs
 * before it signals the group. Print mode offers no protocol method.
 *
 * @param {import('./backend.mjs').RunHandle & {deliver?: (delivery: Delivery) => Promise<{sent: boolean, at: string}>}} handle - The handle of the live run.
 * @param {'protocol' | 'interrupt' | 'interrupt-leader' | 'terminate' | 'kill'} method - The stop method.
 * @returns {Promise<{sent: boolean, at: string}>} Whether the signal reached the run, and when.
 */
export const cancel = async (handle, method) => {
  const delivery = deliveryOf(method, process.platform);
  if (!delivery || typeof handle.deliver !== 'function') return { sent: false, at: new Date().toISOString() };
  return handle.deliver(delivery);
};

const LOG_FLAG = '--log-file';

const namesLogFile = (line, logPath) =>
  [`${LOG_FLAG} ${logPath}`, `${LOG_FLAG} "${logPath}"`].some((form) => {
    const at = line.indexOf(form);
    return at !== -1 && /^(\s|$)/.test(line.slice(at + form.length));
  });

/**
 * Judges whether a live process is the agy process of a recorded run.
 *
 * The identity must match the record. A record with a log path also needs the command line of
 * the process to name that path after `--log-file`, so a reused pid of another program never
 * passes.
 *
 * @param {RunRecord} runRecord - The recorded run.
 * @param {{pid: number, startedAt: string, command: string, commandLine?: string | null}} live - The identity of the live process, with its command line for the provenance check.
 * @returns {boolean} True when the identity and the provenance match the record.
 */
export const isRunProcess = (runRecord, live) => {
  if (!sameIdentity(runRecord, live)) return false;
  if (runRecord.logPath === undefined) return true;
  return typeof live.commandLine === 'string' && namesLogFile(live.commandLine, runRecord.logPath);
};

/**
 * Verifies the recorded agy process of a run: a fresh identity read and the provenance check.
 *
 * @param {RunRecord} runRecord - The recorded run.
 * @returns {Promise<{verified: import('./process.mjs').ProcessIdentity | null, failure: {check: 'identity' | 'provenance', pid: number, reason: string} | null}>} The verified identity, or the failed check.
 */
export const verifyRecorded = async (runRecord) => {
  const current = await identity(runRecord.pid);
  if (!current) return { verified: null, failure: { check: 'identity', pid: runRecord.pid, reason: 'gone' } };
  if (!sameIdentity(current, runRecord)) return { verified: null, failure: { check: 'identity', pid: runRecord.pid, reason: 'identity_changed' } };
  const line = await commandLine(runRecord.pid);
  if (!isRunProcess(runRecord, { ...current, commandLine: line })) return { verified: null, failure: { check: 'provenance', pid: runRecord.pid, reason: 'log_path_mismatch' } };
  const { pgid, ...verified } = current;
  return { verified, failure: null };
};

/**
 * Stops a recorded run whose worker is gone, after the identity and provenance checks.
 *
 * POSIX signals agy's current group, which the identity read reports; Windows kills agy's tree.
 * A failed check sends nothing and reports the check.
 *
 * @param {RunRecord} runRecord - The recorded run.
 * @param {'interrupt' | 'terminate' | 'kill'} method - The stop method.
 * @returns {Promise<StopReport>} The signals sent and the checks that failed.
 */
export const stopRecorded = async (runRecord, method) => {
  const { verified, failure } = await verifyRecorded(runRecord);
  if (!verified) return { signals: [], failures: [failure] };
  const at = new Date().toISOString();
  if (process.platform === 'win32') {
    if (method !== 'kill') return { signals: [], failures: [{ check: 'signal', pid: runRecord.pid, reason: 'not_offered' }] };
    const killed = await killTreeIfSame(verified);
    const signal = { signal: 'taskkill', at, target: 'tree', pid: runRecord.pid, pgid: null, sent: killed.sent, reason: killed.reason };
    return { signals: [signal], failures: killed.sent ? [] : [{ check: 'signal', pid: runRecord.pid, reason: killed.reason }] };
  }
  const sent = await signalGroupIfSame(verified, RECORDED_SIGNALS[method]);
  const signal = { signal: RECORDED_SIGNALS[method], at, target: 'group', pid: runRecord.pid, pgid: sent.pgid, sent: sent.sent, reason: sent.reason };
  return { signals: [signal], failures: sent.sent ? [] : [{ check: 'signal', pid: runRecord.pid, reason: sent.reason }] };
};
