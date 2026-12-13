// SPDX-License-Identifier: Apache-2.0
/** @file Keeps the live index of jobs whose processes can still run, with the request records of reaper starts. */

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA_VERSION, createExclusive, isJobId, readRecord } from './state.mjs';

/**
 * A live entry, `state/live/<job id>.json`, for a job whose processes can still run.
 *
 * The launcher creates it before the spawn. The stop owner of the job removes it after
 * containment, unless the drain names a surviving verified agy process.
 *
 * @typedef {object} LiveEntry
 * @property {number} schemaVersion - The record schema version.
 * @property {string} jobId - The job id.
 * @property {string} workspaceKey - The workspace of the job.
 * @property {'review' | 'task' | 'gate' | 'seed'} kind - The job kind.
 * @property {string} createdAt - When the launcher created the entry, in ISO 8601.
 */

/**
 * A reaper request, `workspaces/<key>/leases/reap-request-<id>.json`, that a reaper start leaves when the reaper lease is held.
 *
 * @typedef {object} ReapRequest
 * @property {number} schemaVersion - The record schema version.
 * @property {string} id - The request id: the job id, or a unique id for a workspace scan.
 * @property {string | null} jobId - The job to reap, or null to scan the workspace again.
 * @property {string} workspaceKey - The workspace of the reaper.
 * @property {'reader' | 'cancel' | 'launch' | 'worker' | 'waiter' | 'ticket' | 'session-start'} requester - The caller that started the reaper.
 * @property {string} requestedAt - When the request was filed, in ISO 8601.
 */

const KINDS = new Set(['review', 'task', 'gate', 'seed']);
const REQUESTERS = new Set(['reader', 'cancel', 'launch', 'worker', 'waiter', 'ticket', 'session-start']);
// WHY: a workspace key names a folder of the state root, so it must not carry a separator or a dot segment.
const WORKSPACE_KEY = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/;
const MAX_RECORD_BYTES = 4096;
const REQUEST_PREFIX = 'reap-request-';

const liveDir = (stateRoot) => join(stateRoot, 'live');
const requestDir = (stateRoot, workspaceKey) => join(stateRoot, 'workspaces', workspaceKey, 'leases');

const listNames = (dir) => {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith('.'));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

const unlinkIfPresent = (path) => {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

/**
 * Tells whether a workspace key can name a folder of the state root.
 *
 * @param {unknown} key - The key.
 * @returns {boolean} True for a well-formed key.
 */
export const isWorkspaceKey = (key) => typeof key === 'string' && WORKSPACE_KEY.test(key);

const checkedFile = (path) => {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) return 'link';
    if (!stats.isFile()) return 'not_regular';
    return stats.size > MAX_RECORD_BYTES ? 'size' : null;
  } catch {
    return 'missing';
  }
};

const entryProblem = (value, jobId) => {
  if (!value || typeof value !== 'object') return 'parse';
  if (value.jobId !== jobId || !isWorkspaceKey(value.workspaceKey) || !KINDS.has(value.kind) || typeof value.createdAt !== 'string') return 'schema';
  return null;
};

/**
 * Creates the live entry of a job through an exclusive create.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {Omit<LiveEntry, 'schemaVersion'>} entry - The entry fields.
 * @returns {boolean} True when this call created the entry, false when it existed.
 * @throws {Error} When the job id cannot name a file or the create fails.
 */
export const addLive = (stateRoot, entry) => {
  if (!isJobId(entry.jobId)) throw new Error(`The job id ${entry.jobId} cannot name a live entry.`);
  mkdirSync(liveDir(stateRoot), { recursive: true, mode: 0o700 });
  return createExclusive(join(liveDir(stateRoot), `${entry.jobId}.json`), { schemaVersion: SCHEMA_VERSION, ...entry });
};

/**
 * Removes the live entry of a job.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} jobId - The job id.
 * @returns {boolean} True when this call removed the entry.
 * @throws {Error} When the delete fails for another reason than a missing entry.
 */
export const removeLive = (stateRoot, jobId) => isJobId(jobId) && unlinkIfPresent(join(liveDir(stateRoot), `${jobId}.json`));

/**
 * Tells whether the live entry of a job exists.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} jobId - The job id.
 * @returns {boolean} True when a file holds the entry name.
 */
export const hasLive = (stateRoot, jobId) => isJobId(jobId) && checkedFile(join(liveDir(stateRoot), `${jobId}.json`)) !== 'missing';

/**
 * Lists and validates the live index.
 *
 * A link, a non-regular file or an entry that fails the schema counts as invalid and is never acted on.
 *
 * @param {string} stateRoot - The opened state root.
 * @returns {{entries: LiveEntry[], invalid: {name: string, reason: string}[]}} The valid entries and the rejected names.
 * @throws {Error} When the live folder cannot be listed for another reason than its absence.
 */
export const listLive = (stateRoot) =>
  listNames(liveDir(stateRoot)).reduce(
    (found, name) => {
      const jobId = name.endsWith('.json') ? name.slice(0, -'.json'.length) : null;
      if (!jobId || !isJobId(jobId)) return { ...found, invalid: [...found.invalid, { name, reason: 'name' }] };
      const path = join(liveDir(stateRoot), name);
      const fileProblem = checkedFile(path);
      if (fileProblem) return fileProblem === 'missing' ? found : { ...found, invalid: [...found.invalid, { name, reason: fileProblem }] };
      const value = readRecord(path);
      const problem = entryProblem(value, jobId);
      return problem ? { ...found, invalid: [...found.invalid, { name, reason: problem }] } : { ...found, entries: [...found.entries, value] };
    },
    { entries: [], invalid: [] },
  );

/**
 * Files a reaper request through an exclusive create.
 *
 * A request for a job keeps the job id as its id, so a second start for the same job finds the
 * first request. A scan request gets a unique id.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {Omit<ReapRequest, 'schemaVersion' | 'id' | 'requestedAt'>} request - The request fields.
 * @returns {ReapRequest} The filed request, or the earlier request of the same job.
 * @throws {Error} When the workspace key or the job id cannot name a file, or the create fails.
 */
export const addReapRequest = (stateRoot, request) => {
  if (!isWorkspaceKey(request.workspaceKey)) throw new Error('The workspace key cannot name a folder.');
  if (request.jobId !== null && !isJobId(request.jobId)) throw new Error(`The job id ${request.jobId} cannot name a request.`);
  const id = request.jobId ?? `scan-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const record = { schemaVersion: SCHEMA_VERSION, id, jobId: request.jobId, workspaceKey: request.workspaceKey, requester: request.requester, requestedAt: new Date().toISOString() };
  const dir = requestDir(stateRoot, request.workspaceKey);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${REQUEST_PREFIX}${id}.json`);
  return createExclusive(path, record) ? record : readRecord(path) ?? record;
};

const validRequest = (value, id, workspaceKey) =>
  Boolean(value) &&
  value.id === id &&
  value.workspaceKey === workspaceKey &&
  (value.jobId === null || (typeof value.jobId === 'string' && isJobId(value.jobId))) &&
  REQUESTERS.has(value.requester) &&
  typeof value.requestedAt === 'string';

/**
 * Lists the reaper requests of a workspace in filing order.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @returns {ReapRequest[]} The requests that pass the schema.
 * @throws {Error} When the requests folder cannot be listed for another reason than its absence.
 */
export const listReapRequests = (stateRoot, workspaceKey) => {
  if (!isWorkspaceKey(workspaceKey)) return [];
  const dir = requestDir(stateRoot, workspaceKey);
  return listNames(dir)
    .filter((name) => name.startsWith(REQUEST_PREFIX) && name.endsWith('.json'))
    .map((name) => {
      const id = name.slice(REQUEST_PREFIX.length, -'.json'.length);
      const path = join(dir, name);
      if (checkedFile(path)) return null;
      const value = readRecord(path);
      return validRequest(value, id, workspaceKey) ? value : null;
    })
    .filter(Boolean)
    .toSorted((left, right) => left.requestedAt.localeCompare(right.requestedAt) || left.id.localeCompare(right.id));
};

/**
 * Deletes one reaper request after the reaper served it.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} id - The request id.
 * @returns {boolean} True when this call deleted the request.
 * @throws {Error} When the delete fails for another reason than a missing request.
 */
export const removeReapRequest = (stateRoot, workspaceKey, id) =>
  isWorkspaceKey(workspaceKey) && isJobId(id) && unlinkIfPresent(join(requestDir(stateRoot, workspaceKey), `${REQUEST_PREFIX}${id}.json`));
