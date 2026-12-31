// SPDX-License-Identifier: Apache-2.0
/** @file Writes the containment records of a job folder: the descendant ledger, the drain reports and the reap attempts. */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA_VERSION, appendLine, createExclusive, readRecord } from './state.mjs';

/**
 * One line of the descendant ledger, `jobs/<job id>/descendants.ndjson`.
 *
 * The worker appends a line for each new descendant that the adapter's census ties to the run.
 *
 * @typedef {object} LedgerEntry
 * @property {import('./process.mjs').ProcessIdentity} identity - The pid, start time and command name.
 * @property {number} parentPid - The parent pid at the first sighting.
 * @property {number | null} pgid - The process group on POSIX, else null.
 * @property {'agy' | 'early' | 'tool' | 'other'} origin - agy itself; a process seen at the spawn or init census or before the first tool step; a process started during an open command step; any other process.
 * @property {string} firstSeenAt - When a census first saw the process, in ISO 8601.
 * @property {{index: number, toolName: string | null} | null} openStep - The open step at the first sighting, or null.
 */

/**
 * A containment report: `jobs/<job id>/drain.json` from the worker, or `jobs/<job id>/reap-drain.json` from a reaper.
 *
 * Both files come from an exclusive create and never change. The adapter fields of the pipe and
 * group drain keep their names.
 *
 * @typedef {object} DrainRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {string} jobId - The job id.
 * @property {'worker' | 'reaper'} owner - The stop owner that wrote the report.
 * @property {'natural' | 'stop'} end - A natural end, which waits for the recorded groups first, or a stop, which contains at once.
 * @property {boolean} pipesClosed - Whether both pipes closed within the pipe drain.
 * @property {import('./backend-print-stop.mjs').SignalRecord[]} signals - The signals of the stop sequence and of containment, with their times.
 * @property {LedgerEntry[]} survivors - The verified processes still alive after the final census.
 * @property {LedgerEntry[]} unverified - The ledger entries that a reaper could not tie to a verified agy process and did not signal; empty for the worker.
 * @property {{at: string, liveMembers: number}} finalCensus - The final census of the recorded groups.
 * @property {object[]} failures - The failed signals and identity reads with their reasons.
 * @property {string} completedAt - When containment ended, in ISO 8601.
 */

/**
 * One stop attempt of a reaper, `jobs/<job id>/reap-attempt-<n>.json`.
 *
 * A failed attempt leaves the live entry, so a later reaper repeats the stop. The third failed
 * attempt writes `reap-drain.json` with the failure.
 *
 * @typedef {object} ReapAttempt
 * @property {number} schemaVersion - The record schema version.
 * @property {string} jobId - The job id.
 * @property {number} attempt - The attempt number n, from 1.
 * @property {string} reaperId - The reaper that made the attempt.
 * @property {'worker' | 'agy' | 'descendants'} target - What the attempt stopped.
 * @property {'worker_unresponsive' | null} failureClass - `worker_unresponsive` for a delivered worker kill beside an existing outcome, else null.
 * @property {import('./backend-print-stop.mjs').SignalRecord[]} signals - The signals sent with their times.
 * @property {object[]} failures - The failed checks and signals with their reasons.
 * @property {string} at - When the attempt started, in ISO 8601.
 */

const LEDGER_FILE = 'descendants.ndjson';
// WHY: the ledger serves diagnosis and status counts, so a run with a runaway fork loop must not fill the disk.
const LEDGER_CAP_BYTES = 1024 * 1024;
const ATTEMPT = /^reap-attempt-(\d+)\.json$/;
const MAX_ATTEMPT_NUMBER = 1000;

const validIdentity = (value) =>
  Boolean(value) && Number.isInteger(value.pid) && value.pid > 0 && typeof value.startedAt === 'string' && typeof value.command === 'string';

const ledgerLine = (line) => {
  try {
    const value = JSON.parse(line);
    return value && validIdentity(value.identity) && Number.isInteger(value.parentPid) && typeof value.origin === 'string' ? value : null;
  } catch {
    return null;
  }
};

/**
 * Appends one entry to the descendant ledger of a job.
 *
 * @param {string} jobDir - The job folder.
 * @param {LedgerEntry} entry - The new ledger member.
 * @returns {boolean} True when the line was appended within the file cap.
 * @throws {Error} When the append fails.
 */
export const appendLedger = (jobDir, entry) => appendLine(join(jobDir, LEDGER_FILE), JSON.stringify(entry), LEDGER_CAP_BYTES);

/**
 * Reads the descendant ledger of a job, skipping lines that do not parse.
 *
 * @param {string} jobDir - The job folder.
 * @returns {LedgerEntry[]} The entries in append order; empty without a ledger.
 * @throws {Error} When the ledger exists but cannot be read.
 */
export const readLedger = (jobDir) => {
  try {
    return readFileSync(join(jobDir, LEDGER_FILE), 'utf8').split('\n').filter((line) => line.trim()).map(ledgerLine).filter(Boolean);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

/**
 * Gives the file name of the containment report of a stop owner.
 *
 * @param {'worker' | 'reaper'} owner - The stop owner.
 * @returns {'drain.json' | 'reap-drain.json'} The file name.
 */
export const drainFile = (owner) => (owner === 'reaper' ? 'reap-drain.json' : 'drain.json');

/**
 * Writes the containment report of a stop owner through an exclusive create.
 *
 * @param {string} jobDir - The job folder.
 * @param {Omit<DrainRecord, 'schemaVersion'>} record - The report; its owner selects `drain.json` or `reap-drain.json`.
 * @returns {boolean} True when this call created the report, false when it existed.
 * @throws {Error} When the create fails for another reason than an existing report.
 */
export const writeDrain = (jobDir, record) => createExclusive(join(jobDir, drainFile(record.owner)), { schemaVersion: SCHEMA_VERSION, ...record });

/**
 * Reads the containment report of a stop owner.
 *
 * @param {string} jobDir - The job folder.
 * @param {'worker' | 'reaper'} owner - The stop owner.
 * @returns {DrainRecord | undefined} The report, or undefined when it is missing or unreadable.
 */
export const readDrain = (jobDir, owner) => readRecord(join(jobDir, drainFile(owner)));

const attemptNumbers = (jobDir) => {
  try {
    return readdirSync(jobDir).map((name) => name.match(ATTEMPT)).filter(Boolean).map((match) => Number(match[1]));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

/**
 * Lists the reap attempts of a job, oldest first.
 *
 * @param {string} jobDir - The job folder.
 * @returns {ReapAttempt[]} The attempts that parse.
 */
export const readReapAttempts = (jobDir) =>
  attemptNumbers(jobDir)
    .toSorted((left, right) => left - right)
    .map((number) => readRecord(join(jobDir, `reap-attempt-${number}.json`)))
    .filter(Boolean);

/**
 * Creates the next reap-attempt record of a job through an exclusive create.
 *
 * @param {string} jobDir - The job folder.
 * @param {Omit<ReapAttempt, 'schemaVersion' | 'attempt'>} attempt - The attempt fields.
 * @returns {number} The attempt number of the created record.
 * @throws {Error} When no free number is found or the create fails.
 */
export const createReapAttempt = (jobDir, attempt) => {
  const next = (number) => {
    if (number > MAX_ATTEMPT_NUMBER) throw new Error(`No free reap-attempt number in ${jobDir}.`);
    const created = createExclusive(join(jobDir, `reap-attempt-${number}.json`), { schemaVersion: SCHEMA_VERSION, ...attempt, attempt: number });
    return created ? number : next(number + 1);
  };
  return next(Math.max(0, ...attemptNumbers(jobDir)) + 1);
};
