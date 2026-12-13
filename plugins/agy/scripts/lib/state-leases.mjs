// SPDX-License-Identifier: Apache-2.0
/** @file Takes, releases and reclaims the lease records of shared resources through exclusive creates and renames. */

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { SCHEMA_VERSION, createExclusive, readRecord, writeAtomic } from './state.mjs';
import { sameIdentity } from './supervision.mjs';

/**
 * A lease record, `state/leases/run-<k>.json` for a run slot and `workspaces/<key>/leases/<name>.json` for every other resource.
 *
 * Only the holder writes a lease. The holder removes it, or the reaper of the holder's workspace
 * reclaims it once the holder is gone. A lease guards no state file.
 *
 * @typedef {object} LeaseRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {string} name - The lease name: `write-slot`, `conversation-<id>`, `run-<k>`, `reaper`, `gate-<session id>` or `transfer-<ledger key>`.
 * @property {string | null} jobId - The holding job, or null for a reaper or a Stop entry.
 * @property {string | null} reaperId - The holding reaper, or null.
 * @property {string | null} sessionId - The session of a Stop entry that holds a gate lease, or null.
 * @property {string} workspaceKey - The workspace of the holder.
 * @property {import('./process.mjs').ProcessIdentity} holder - The identity of the holder process.
 * @property {string} takenAt - When the holder took or last renewed the lease, in ISO 8601; the age of the lease counts from it.
 */

/**
 * The resource that a lease guards.
 *
 * @typedef {object} LeaseResource
 * @property {'write-slot' | 'conversation' | 'run-slot' | 'reaper' | 'gate' | 'transfer'} kind - The resource kind.
 * @property {string} workspaceKey - The workspace of the resource or of the holder of a run slot.
 * @property {string | number | null} key - The conversation id, run-slot number, session id or ledger key; null for the write slot and the reaper role.
 */

// WHY: a key names a file inside the leases folder, so it must not carry a separator, a dot segment or a control character.
const SAFE_KEY = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
const MAX_LEASE_BYTES = 4096;
const RUN_SLOT = /^run-(\d+)$/;
const NAMED = Object.freeze({
  'write-slot': () => 'write-slot',
  reaper: () => 'reaper',
  conversation: (key) => `conversation-${key}`,
  gate: (key) => `gate-${key}`,
  transfer: (key) => `transfer-${key}`,
  'run-slot': (key) => `run-${key}`,
});
const KEYED = Object.freeze([
  ['conversation-', 'conversation'],
  ['gate-', 'gate'],
  ['transfer-', 'transfer'],
]);

/**
 * Names the lease file of a resource.
 *
 * @param {LeaseResource} resource - The resource.
 * @returns {string} The lease name, such as `write-slot` or `run-2`.
 * @throws {Error} When the kind is unknown or the key cannot name a file.
 */
export const leaseName = (resource) => {
  const name = NAMED[resource.kind];
  if (!name) throw new Error(`Unknown lease kind ${resource.kind}.`);
  const keyed = resource.kind !== 'write-slot' && resource.kind !== 'reaper';
  if (keyed && !SAFE_KEY.test(String(resource.key ?? ''))) throw new Error(`The lease key of ${resource.kind} cannot name a file.`);
  return name(resource.key);
};

const leaseDir = (stateRoot, resource) =>
  resource.kind === 'run-slot' ? join(stateRoot, 'leases') : join(stateRoot, 'workspaces', resource.workspaceKey, 'leases');

/**
 * Gives the path of the lease file of a resource.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {LeaseResource} resource - The resource.
 * @returns {string} The lease file path.
 * @throws {Error} When the resource cannot name a file.
 */
export const leasePath = (stateRoot, resource) => join(leaseDir(stateRoot, resource), `${leaseName(resource)}.json`);

const validIdentity = (value) =>
  Boolean(value) && Number.isInteger(value.pid) && value.pid > 0 && typeof value.startedAt === 'string' && typeof value.command === 'string';

const validRecord = (value, name) =>
  Boolean(value) &&
  typeof value === 'object' &&
  value.name === name &&
  typeof value.workspaceKey === 'string' &&
  typeof value.takenAt === 'string' &&
  validIdentity(value.holder);

/**
 * Reads the lease record of a resource under the reader checks.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {LeaseResource} resource - The resource.
 * @returns {LeaseRecord | null} The record, or null when the lease is free, is no regular file or fails the schema.
 * @throws {Error} When the resource cannot name a file.
 */
export const readLease = (stateRoot, resource) => {
  const path = leasePath(stateRoot, resource);
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.size > MAX_LEASE_BYTES) return null;
  } catch {
    return null;
  }
  const value = readRecord(path);
  return validRecord(value, leaseName(resource)) ? value : null;
};

/**
 * Tells whether a lease file exists, readable or not.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {LeaseResource} resource - The resource.
 * @returns {boolean} True when a file holds the lease name.
 * @throws {Error} When the resource cannot name a file.
 */
export const leaseExists = (stateRoot, resource) => {
  try {
    lstatSync(leasePath(stateRoot, resource));
    return true;
  } catch {
    return false;
  }
};

/**
 * Takes a lease through an exclusive create.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {LeaseResource} resource - The resource to lease.
 * @param {Omit<LeaseRecord, 'schemaVersion' | 'name' | 'takenAt'>} holder - The holder fields of the record.
 * @returns {{taken: boolean, record: LeaseRecord | null}} Whether this call took the lease, with the record that holds it; the record is null when it cannot be read.
 * @throws {Error} When the resource cannot name a file or the create fails for another reason than an existing lease.
 */
export const takeLease = (stateRoot, resource, holder) => {
  mkdirSync(leaseDir(stateRoot, resource), { recursive: true, mode: 0o700 });
  const record = {
    schemaVersion: SCHEMA_VERSION,
    name: leaseName(resource),
    jobId: holder.jobId ?? null,
    reaperId: holder.reaperId ?? null,
    sessionId: holder.sessionId ?? null,
    workspaceKey: holder.workspaceKey,
    holder: holder.holder,
    takenAt: new Date().toISOString(),
  };
  if (createExclusive(leasePath(stateRoot, resource), record)) return { taken: true, record };
  return { taken: false, record: readLease(stateRoot, resource) };
};

/**
 * Removes a lease that the calling holder took.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {LeaseResource} resource - The leased resource.
 * @param {import('./process.mjs').ProcessIdentity} holder - The identity of the calling holder; another holder's lease stays.
 * @returns {boolean} True when this call removed the lease.
 * @throws {Error} When the resource cannot name a file or the delete fails for another reason than a missing file.
 */
export const releaseLease = (stateRoot, resource, holder) => {
  const record = readLease(stateRoot, resource);
  if (!record || !sameIdentity(record.holder, holder)) return false;
  try {
    unlinkSync(leasePath(stateRoot, resource));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

/**
 * Renews a lease that the calling holder holds, so its age counts from now.
 *
 * A holder that still works renews its lease, so a stale rule that counts the age of a lease to
 * free the lease of a crashed holder never frees it. A reclaim that read the older record then
 * finds another record and leaves the lease.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {LeaseResource} resource - The leased resource.
 * @param {import('./process.mjs').ProcessIdentity} holder - The identity of the calling holder; another holder's lease stays.
 * @returns {boolean} True when this call renewed the lease.
 * @throws {Error} When the resource cannot name a file or the write fails.
 */
export const renewLease = (stateRoot, resource, holder) => {
  const record = readLease(stateRoot, resource);
  if (!record || !sameIdentity(record.holder, holder)) return false;
  writeAtomic(leasePath(stateRoot, resource), { ...record, takenAt: new Date().toISOString() });
  return true;
};

const sameRecord = (left, right) => Boolean(left && right) && sameIdentity(left.holder, right.holder) && left.takenAt === right.takenAt;

/**
 * Moves a stale lease aside by a rename to a unique name, so a new holder can create it.
 *
 * The rename admits one reclaimer. The caller judges the holder stale first. When a race moved a
 * fresh lease instead, the call links it back unless a newer holder took the name meanwhile.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {LeaseResource} resource - The leased resource.
 * @param {LeaseRecord} stale - The record that the caller judged stale; a lease with another holder stays.
 * @returns {boolean} True when this call moved the lease aside.
 * @throws {Error} When the resource cannot name a file or the rename fails for another reason than a missing file.
 */
export const reclaimLease = (stateRoot, resource, stale) => {
  const path = leasePath(stateRoot, resource);
  if (!sameRecord(readLease(stateRoot, resource), stale)) return false;
  const aside = `${path}.reclaimed-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  const moved = readRecord(aside);
  if (!sameRecord(moved, stale)) {
    if (moved) createExclusive(path, moved);
    unlinkSync(aside);
    return false;
  }
  unlinkSync(aside);
  return true;
};

const resourceOf = (name, workspaceKey, record) => {
  const run = name.match(RUN_SLOT);
  if (run) return { kind: 'run-slot', workspaceKey: record?.workspaceKey ?? '', key: Number(run[1]) };
  if (name === 'write-slot' || name === 'reaper') return { kind: name, workspaceKey, key: null };
  const keyed = KEYED.find(([prefix]) => name.startsWith(prefix));
  return keyed && SAFE_KEY.test(name.slice(keyed[0].length)) ? { kind: keyed[1], workspaceKey, key: name.slice(keyed[0].length) } : null;
};

const leaseNames = (dir) => {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('.') && !name.startsWith('reap-request-'))
      .map((name) => name.slice(0, -'.json'.length));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

/**
 * Lists the leases of a workspace, or the run slots of the state root.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string | null} workspaceKey - The workspace whose leases to list, or null for the run slots.
 * @returns {{resource: LeaseResource, record: LeaseRecord | null}[]} The leases; a record is null when it cannot be read.
 * @throws {Error} When the leases folder cannot be listed for another reason than its absence.
 */
export const listLeases = (stateRoot, workspaceKey) => {
  const runSlots = workspaceKey === null;
  const dir = runSlots ? join(stateRoot, 'leases') : join(stateRoot, 'workspaces', workspaceKey, 'leases');
  return leaseNames(dir)
    .filter((name) => RUN_SLOT.test(name) === runSlots)
    .map((name) => {
      const probe = resourceOf(name, workspaceKey ?? '', null);
      if (!probe) return null;
      const record = readLease(stateRoot, probe);
      return { resource: resourceOf(name, workspaceKey ?? '', record), record };
    })
    .filter(Boolean);
};
