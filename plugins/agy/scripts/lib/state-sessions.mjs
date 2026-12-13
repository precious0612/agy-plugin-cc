// SPDX-License-Identifier: Apache-2.0
/** @file Writes the session records of the state root: numbered start and end records, clear halves, their claims and the /clear link. */

import { mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { LINEAGE_LIMIT, canonicalSessionId } from './session-links.mjs';
import { SCHEMA_VERSION, createExclusive, createNumbered, createTerminal, isSessionId, readChecked } from './state.mjs';

const SESSION_RECORD_BYTES = 64 * 1024;
const HALF_NAME = /^(\d{1,10})-(end|start)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json(\.claimed)?$/;
const START_NAME = /^start-(\d{1,15})\.json$/;
const COMPLETERS = new Set(['SessionStart', 'SessionEnd']);

/**
 * A numbered start record, `sessions/<session id>/start-<n>.json`, which the SessionStart entry of that session creates exclusively for each start.
 *
 * @typedef {object} StartRecord
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} sessionId - The session id, a lowercase UUID.
 * @property {string | null} source - The SessionStart source: startup, resume, clear, compact or fork; unread when the input missed its bound.
 * @property {string | null} transcriptPath - The transcript path of the hook input; null for an unread input.
 * @property {string | null} scratchpadDir - The scratchpad folder of the hook input.
 * @property {string | null} cwd - The working folder of the hook input.
 * @property {string | null} workspaceKey - The workspace key of the working folder, or null without one.
 * @property {number} hostPid - The parent pid of the hook entry, which is the Claude Code process.
 * @property {string} at - The write time, ISO 8601.
 */

/**
 * A numbered end record, `sessions/<session id>/end-<n>.json`, which the SessionEnd entry of that session creates exclusively for each end.
 *
 * @typedef {object} EndRecord
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} sessionId - The session id, a lowercase UUID.
 * @property {string | null} reason - The SessionEnd reason: clear, resume, logout, prompt_input_exit or other; unread when the input missed its bound.
 * @property {number} hostPid - The parent pid of the hook entry.
 * @property {string} at - The write time, ISO 8601.
 */

/**
 * One half of a /clear, `clear-halves/<host pid>-<end or start>-<session id>.json`; a claim renames it to `<name>.claimed`.
 *
 * The SessionEnd entry with the reason clear creates the end half, and the SessionStart entry with
 * the source clear creates the start half, each through an exclusive create. An unread input
 * creates no half.
 *
 * @typedef {object} ClearHalf
 * @property {number} schemaVersion - The schema version of the record.
 * @property {'end' | 'start'} side - The hook entry that wrote the half.
 * @property {string} sessionId - The session id of the writing entry.
 * @property {number} hostPid - The parent pid of the hook entry, which both entries of one /clear share.
 * @property {number} atMs - The write time in epoch milliseconds.
 * @property {string | null} workspaceKey - The workspace key of the working folder of the entry, or null without one.
 */

/**
 * One clear half as the listing of `clear-halves/` found it.
 *
 * @typedef {ClearHalf & {name: string, claimed: boolean}} HalfEntry
 */

/**
 * The /clear link of a session, `sessions/<session id>/link.json`, which the hook entry that completes a pair creates exclusively.
 *
 * The record keeps its times in epoch milliseconds, because the lineage rule compares them with the
 * time part of job ids.
 *
 * @typedef {object} SessionLink
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} sessionId - The new session, the session of the start half.
 * @property {string} predecessorId - The session that /clear ended, the session of the end half.
 * @property {number} clearedAtMs - The clear time: the earlier of the two half times.
 * @property {import('./session-links.mjs').LineagePair[]} lineage - The lineage snapshot: the predecessor with its bound, then the predecessor's own pairs; newest first, at most 32 pairs.
 * @property {number} hostPid - The host process id of both halves.
 * @property {number} endHalfAtMs - The time of the end half.
 * @property {number} startHalfAtMs - The time of the start half.
 * @property {'SessionStart' | 'SessionEnd'} completedBy - The hook entry that completed the pair.
 */

/**
 * The link records that the lineage of a session needs, with a notice for each record that failed the reader checks.
 *
 * @typedef {object} LinkRead
 * @property {SessionLink[]} links - The valid link records, newest first: the record of the session, then the record of the oldest predecessor in its snapshot.
 * @property {string[]} notices - Plugin-text notices that name each invalid record; an invalid record counts as absent.
 */

const sessionDir = (stateRoot, sessionId) => join(stateRoot, 'sessions', sessionId);

const halvesDir = (stateRoot) => join(stateRoot, 'clear-halves');

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const isPid = (value) => Number.isSafeInteger(value) && value > 0;

const listNames = (dir) => {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

/**
 * Names the file of an unclaimed clear half: `<host pid>-<end or start>-<session id>.json`.
 *
 * @param {Pick<ClearHalf, 'hostPid' | 'side' | 'sessionId'>} half - The half.
 * @returns {string} The file name.
 */
export const halfName = (half) => `${half.hostPid}-${half.side}-${half.sessionId}.json`;

/**
 * Creates the next numbered start record of a session.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} sessionId - The checked session id.
 * @param {StartRecord} record - The record.
 * @returns {string} The path of the created record.
 */
export const createStartRecord = (stateRoot, sessionId, record) => createNumbered(sessionDir(stateRoot, sessionId), 'start', record);

/**
 * Creates the next numbered end record of a session.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} sessionId - The checked session id.
 * @param {EndRecord} record - The record.
 * @returns {string} The path of the created record.
 */
export const createEndRecord = (stateRoot, sessionId, record) => createNumbered(sessionDir(stateRoot, sessionId), 'end', record);

/**
 * Creates one clear half through an exclusive create.
 *
 * A create that meets an existing half of the same name leaves the entry without a half, so that
 * /clear gets no link.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {ClearHalf} half - The half.
 * @returns {string | null} The path of the created half, or null when a half of that name existed.
 * @throws {Error} When the session id is not canonical or the host process id is no pid, or when the write fails for another reason.
 */
export const createHalf = (stateRoot, half) => {
  if (!isSessionId(half.sessionId) || !isPid(half.hostPid)) throw new Error('A clear half needs a canonical session id and a host process id.');
  mkdirSync(halvesDir(stateRoot), { recursive: true, mode: 0o700 });
  const path = join(halvesDir(stateRoot), halfName(half));
  return createExclusive(path, { ...half, schemaVersion: SCHEMA_VERSION }) ? path : null;
};

/**
 * Claims a clear half by a rename to `.claimed`, so that only one entry completes the pair.
 *
 * The first rename removes the source name, so a second claim of the same half fails.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} name - The file name of the unclaimed half.
 * @returns {boolean} True when this call claimed the half; false when another entry claimed it first.
 * @throws {Error} When the name is no unclaimed half name, or when the rename fails for another reason.
 */
export const claimHalf = (stateRoot, name) => {
  const match = name.match(HALF_NAME);
  if (!match || match[4]) throw new Error(`${name} names no unclaimed clear half.`);
  const path = join(halvesDir(stateRoot), name);
  try {
    renameSync(path, `${path}.claimed`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

const isLineagePair = (entry) => isObject(entry) && isSessionId(entry.sessionId) && Number.isFinite(entry.boundMs);

const validLink = (sessionId) => (value) =>
  isObject(value) &&
  value.schemaVersion === SCHEMA_VERSION &&
  value.sessionId === sessionId &&
  isSessionId(value.predecessorId) &&
  value.predecessorId !== sessionId &&
  Number.isFinite(value.clearedAtMs) &&
  Array.isArray(value.lineage) &&
  value.lineage.length <= LINEAGE_LIMIT &&
  value.lineage.every(isLineagePair) &&
  isPid(value.hostPid) &&
  Number.isFinite(value.endHalfAtMs) &&
  Number.isFinite(value.startHalfAtMs) &&
  COMPLETERS.has(value.completedBy);

const readLink = (stateRoot, sessionId) => {
  if (!isSessionId(sessionId)) return { status: 'absent', value: null, problem: null };
  return readChecked(join(sessionDir(stateRoot, sessionId), 'link.json'), { maxBytes: SESSION_RECORD_BYTES, validate: validLink(sessionId) });
};

/**
 * Creates the /clear link of a session through an exclusive create, and flushes it as a terminal record.
 *
 * An existing link with the same predecessor counts as success, because two entries that each
 * claimed a half create the same link. An existing link with another predecessor stays, and the
 * pairing counts as failed.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {SessionLink} link - The link.
 * @returns {boolean} True when the link of this predecessor exists after the call.
 * @throws {Error} When the session id is not canonical, or when the write fails.
 */
export const createLink = (stateRoot, link) => {
  if (!isSessionId(link.sessionId)) throw new Error('A link needs a canonical session id.');
  const dir = sessionDir(stateRoot, link.sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (createTerminal(join(dir, 'link.json'), { ...link, schemaVersion: SCHEMA_VERSION })) return true;
  const existing = readLink(stateRoot, link.sessionId);
  return existing.status === 'valid' && existing.value.predecessorId === link.predecessorId;
};

const linkNotice = (sessionId, read) => `Session link of ${sessionId.slice(0, 8)} unreadable (${read.problem}); it counts as absent.`;

/**
 * Reads the link records that the lineage of a session needs, with the notices of invalid records.
 *
 * The function reads the link record of the session and, when its snapshot names predecessors, the
 * link record of the oldest one, which catches a pair that completed late. Each read opens no link,
 * accepts a regular file of at most 64 KiB of the current user and checks the schema.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string | null} sessionId - The session id in either case, or null.
 * @returns {LinkRead} The valid records and the notices.
 */
export const readLinkRecords = (stateRoot, sessionId) => {
  const id = canonicalSessionId(sessionId);
  if (id === null) return { links: [], notices: [] };
  const own = readLink(stateRoot, id);
  const ownNotices = own.status === 'invalid' ? [linkNotice(id, own)] : [];
  if (own.status !== 'valid') return { links: [], notices: ownNotices };
  const oldestId = own.value.lineage.at(-1)?.sessionId ?? own.value.predecessorId;
  const oldest = readLink(stateRoot, oldestId);
  return {
    links: oldest.status === 'valid' ? [own.value, oldest.value] : [own.value],
    notices: oldest.status === 'invalid' ? [linkNotice(oldestId, oldest)] : [],
  };
};

/**
 * Reads the /clear links that the lineage of a session needs.
 *
 * An invalid record counts as absent; `readLinkRecords` also returns its notice.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} sessionId - The session whose lineage is read.
 * @returns {SessionLink[]} The links, newest first.
 */
export const readLinks = (stateRoot, sessionId) => readLinkRecords(stateRoot, sessionId).links;

const validHalf = (match) => (value) =>
  isObject(value) &&
  value.schemaVersion === SCHEMA_VERSION &&
  value.side === match[2] &&
  value.sessionId === match[3] &&
  value.hostPid === Number(match[1]) &&
  Number.isFinite(value.atMs);

const halfEntry = (stateRoot, name) => {
  const match = name.match(HALF_NAME);
  if (!match) return [];
  const read = readChecked(join(halvesDir(stateRoot), name), { maxBytes: SESSION_RECORD_BYTES, validate: validHalf(match) });
  if (read.status !== 'valid') return [];
  const { side, sessionId, hostPid, atMs } = read.value;
  const claimed = Boolean(match[4]);
  return [
    {
      schemaVersion: SCHEMA_VERSION,
      side,
      sessionId,
      hostPid,
      atMs,
      workspaceKey: read.value.workspaceKey ?? null,
      name: claimed ? name.slice(0, -'.claimed'.length) : name,
      claimed,
    },
  ];
};

/**
 * Lists the clear halves of the state root, claimed ones included, without following links.
 *
 * @param {string} stateRoot - The opened state root.
 * @returns {HalfEntry[]} The halves that pass the reader checks.
 */
export const listHalves = (stateRoot) => listNames(halvesDir(stateRoot)).flatMap((name) => halfEntry(stateRoot, name));

const validStart = (sessionId) => (value) => isObject(value) && value.schemaVersion === SCHEMA_VERSION && value.sessionId === sessionId;

/**
 * Reads the start records of a session under the reader checks.
 *
 * Readers that need a transcript take the newest record that holds a transcript path; an unread
 * start holds none. The scratchpad folder of any record admits an args file.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} sessionId - The canonical session id.
 * @returns {StartRecord[]} The valid start records, newest first.
 */
export const readStartRecords = (stateRoot, sessionId) => {
  if (!isSessionId(sessionId)) return [];
  const dir = sessionDir(stateRoot, sessionId);
  return listNames(dir)
    .map((name) => ({ name, number: Number(name.match(START_NAME)?.[1] ?? 0) }))
    .filter(({ number }) => number > 0)
    .toSorted((left, right) => right.number - left.number)
    .map(({ name }) => readChecked(join(dir, name), { maxBytes: SESSION_RECORD_BYTES, validate: validStart(sessionId) }))
    .filter((read) => read.status === 'valid')
    .map((read) => read.value);
};
