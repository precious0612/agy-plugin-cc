// SPDX-License-Identifier: Apache-2.0
/** @file Decides lease admission, queue order and stale holders for every shared resource, without effects. */

import { bounds } from './supervision.mjs';

/**
 * One lease as the admission rule reads it: a resource and its current holder.
 *
 * @typedef {object} Lease
 * @property {string} name - The lease name: `write-slot`, `conversation-<id>`, `run-<k>`, `reaper`, `gate-<session id>` or `transfer-<ledger key>`.
 * @property {string | null} workspaceKey - The workspace of the lease, or null for a run slot of the state root.
 * @property {import('./state-leases.mjs').LeaseRecord | null} holder - The lease record, or null for a free lease.
 * @property {boolean} [stale] - Whether the caller judged the holder stale with `staleHolder`; absent counts as live.
 */

/**
 * One job that waits for a lease, as the job views show it in phase `waiting-for-slot`.
 *
 * @typedef {object} Waiter
 * @property {string} jobId - The job id; ids sort by creation time.
 * @property {number} createdAtMs - The creation time of the job in milliseconds since the epoch.
 * @property {string} wants - The lease kind that the job waits for: `write-slot`, `conversation`, `run-slot` or `transfer`; it holds no key. The caller passes only the waiters that want the same lease as the job: the same kind, and for a `conversation` or `transfer` lease also the same key.
 * @property {boolean} stale - Whether the heartbeat of the waiting worker is stale; a stale waiter does not count.
 */

/**
 * The admission decision for one wanted lease.
 *
 * @typedef {object} Admission
 * @property {boolean} admitted - Whether the job may take the lease now.
 * @property {string | null} lease - The lease name to take, such as `run-2`, or null when the job waits.
 * @property {string[]} holders - The holder ids of the wanted leases while the job waits.
 * @property {string[]} ahead - The job ids of older live waiters that want the same lease.
 * @property {string[]} staleHolders - The holder ids that a waiter reports to the reaper of the holder's workspace.
 */

/**
 * The facts about a lease holder that the stale rule reads.
 *
 * @typedef {object} HolderFacts
 * @property {boolean} holderAlive - Whether a fresh identity read matches the holder process.
 * @property {boolean | null} jobTerminal - Whether the holding job is terminal; null for a lease without a job.
 * @property {boolean | null} liveEntry - Whether the live entry of the holding job exists; null for a lease without a job.
 * @property {boolean | null} agySurvivor - Whether a recorded agy process of the holding job still lives; null for a lease other than a conversation lease.
 * @property {boolean} [agyUnknown] - Whether the recorded agy process of the terminal holding job is unknown while its live entry exists.
 * @property {number} ageMs - The age of the lease record.
 * @property {number} [staleAfterMs] - The age after which a reaper lease is stale; the reaper bound of 150 s when absent.
 */

const REAPER_LEASE_STALE_MS = bounds('review', 'review-read-only').reaper.leaseStaleMs;

const holderId = (record) => record.jobId ?? record.reaperId ?? record.sessionId ?? 'unknown';

const olderThan = (waiter, job) => waiter.createdAtMs < job.createdAtMs || (waiter.createdAtMs === job.createdAtMs && waiter.jobId < job.jobId);

/**
 * Decides whether a job may take a lease now.
 *
 * A job takes a free lease only when no older live waiter wants it. A waiter with a stale heartbeat
 * does not count. For run slots, `leases` lists one entry per slot of the run budget, so with two
 * free slots one older waiter still leaves one slot to the job; the job takes the free slot after
 * the ones its older waiters take.
 *
 * @param {{jobId: string, createdAtMs: number, wants: string}} job - The job that asks.
 * @param {Lease[]} leases - The leases of the wanted kind.
 * @param {Waiter[]} waiters - The jobs that wait in phase `waiting-for-slot`.
 * @returns {Admission} The decision.
 */
export const admit = (job, leases, waiters) => {
  const free = leases.filter((lease) => lease.holder === null);
  const held = leases.filter((lease) => lease.holder !== null);
  const ahead = waiters
    .filter((waiter) => !waiter.stale && waiter.wants === job.wants && waiter.jobId !== job.jobId && olderThan(waiter, job))
    .toSorted((left, right) => left.createdAtMs - right.createdAtMs || left.jobId.localeCompare(right.jobId))
    .map((waiter) => waiter.jobId);
  const admitted = free.length > ahead.length;
  return {
    admitted,
    lease: admitted ? free[ahead.length].name : null,
    holders: admitted ? [] : held.map((lease) => holderId(lease.holder)),
    ahead,
    staleHolders: held.filter((lease) => lease.stale === true).map((lease) => holderId(lease.holder)),
  };
};

/**
 * Judges whether the holder of a lease is gone, so the reaper of its workspace may reclaim it.
 *
 * A reaper lease is stale after 150 s, so a reaper killed during its pass never blocks reaping.
 * Every other lease is stale only when its holder process is gone. A lease that a job holds also
 * needs a terminal job. An unknown agy process keeps the job's leases while its live entry exists.
 * A conversation lease also needs the live entry to be gone and no recorded agy survivor to live.
 *
 * @param {Lease} lease - The held lease.
 * @param {HolderFacts} facts - The facts about its holder.
 * @returns {boolean} True when the holder is stale.
 */
export const staleHolder = (lease, facts) => {
  if (lease.name === 'reaper') return facts.ageMs > (facts.staleAfterMs ?? REAPER_LEASE_STALE_MS);
  if (facts.holderAlive) return false;
  if (facts.jobTerminal === false) return false;
  if (facts.agyUnknown) return false;
  if (lease.name.startsWith('conversation-')) return facts.jobTerminal === true && facts.liveEntry === false && facts.agySurvivor === false;
  return true;
};
