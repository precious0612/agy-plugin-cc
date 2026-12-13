// SPDX-License-Identifier: Apache-2.0
/** @file Writes and reads the transfer records of a workspace: pending files, consent records and numbered ledger records. */

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createExclusive, readChecked } from './state.mjs';

/**
 * The counts that a preview shows, without transcript text.
 *
 * @typedef {object} TransferCounts
 * @property {number} keptTurns - The turns that the handoff sends.
 * @property {number} totalTurns - The kept turns of the whole transcript before the end marker.
 * @property {number} droppedByBudget - The older turns that the budget left out whole.
 * @property {number} handoffBytes - The size of the pending handoff file.
 * @property {number} payloadBytes - The rendered size of the quoted turns and the marker lines, which the 256 KiB budget bounds.
 * @property {number} truncatedTurns - The sent turns that the message cap cut.
 * @property {Partial<Record<import('./redact.mjs').RedactionKind, number>>} redactions - The masks per kind in the sent turns.
 * @property {Record<string, number>} recordTypes - The records left out per record type.
 * @property {Record<string, number>} blockTypes - The content blocks left out per block type.
 * @property {{isMeta: number, isSidechain: number}} flagged - The records left out per flag.
 * @property {number} unreadableLines - The lines that are not one JSON object.
 * @property {boolean} lag - Whether the last line was partial.
 * @property {boolean} endMarkerFound - Whether the transfer command record ended the handoff.
 * @property {string[]} gapReport - The gap report lines of the seed prompt, plugin text only.
 */

/**
 * The counts of repository customizations that the seed loads, from the git file list and without content reads.
 *
 * The field names are those of the review load disclosure, so one counting rule serves both.
 *
 * @typedef {object} LoadDisclosure
 * @property {number} hooksFiles - The repository hooks.json files.
 * @property {number} mcpConfigFiles - The MCP configuration files.
 * @property {number} pluginManifests - The plugin manifests.
 * @property {number} pluginFolders - The plugin folders.
 * @property {number} agentFiles - The agent files.
 */

/**
 * A pending record, `workspaces/<key>/transfers/pending/<transfer id>.json`, mode 0600. It holds no transcript text.
 *
 * @typedef {object} PendingRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {string} transferId - The plugin token of 32 hex characters.
 * @property {string} sessionId - The Claude session that ran the preview; only that session can confirm.
 * @property {string} sourceSessionId - The stem of the source file name in UUID form, else the sha256 of its real path.
 * @property {string} sourcePath - The real path of the transcript.
 * @property {number} sourceBytes - The byte length that the preview read.
 * @property {import('./transcript.mjs').TurnPosition | null} handoffEnd - The position of the last kept turn.
 * @property {string} payloadDigest - The sha256 of the pending handoff file, the exact bytes that agy receives.
 * @property {TransferCounts} counts - The counts that the preview shows.
 * @property {LoadDisclosure | null} loadDisclosure - The repository customizations that the seed loads, or null when the counts are unavailable.
 * @property {string} ledgerKey - The key of the source session and the workspace root.
 * @property {number} ledgerNumber - The newest ledger number of the key at the preview, 0 without a record.
 * @property {boolean} fresh - Whether the call passed `--fresh`.
 * @property {{workspaceRoot: string, workspaceKey: string}} destination - The workspace whose root the seed runs in.
 * @property {string} createdAt - The creation time.
 * @property {string} expiresAt - The expiry, 30 min after the creation.
 * @property {string} disclosureVersion - The version of the transfer disclosure that the preview printed.
 */

/**
 * A consent record, `workspaces/<key>/transfers/consents/<transfer id>.json`. It never changes.
 *
 * @typedef {object} ConsentRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {string} transferId - The confirmed transfer.
 * @property {string} sessionId - The Claude session that confirmed.
 * @property {string} at - The consent time.
 * @property {string} payloadDigest - The digest of the bytes that the consent covers.
 */

/**
 * A ledger record, `workspaces/<key>/transfers/ledger/<ledger key>/<n>.json`. The newest number of a key is current.
 *
 * @typedef {object} LedgerRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {string} key - The ledger key.
 * @property {number} number - The number of the record within its key.
 * @property {string} sourceSessionId - The source session id.
 * @property {string} sourcePath - The real path of the source.
 * @property {string} workspaceRoot - The canonical workspace root, which owns the seeded conversation.
 * @property {string} conversationId - The seeded agy conversation.
 * @property {import('./transcript.mjs').TurnPosition | null} handoffEnd - The handoff end of the seed.
 * @property {string} payloadDigest - The digest of the bytes that the seed sent.
 * @property {string | null} agyVersion - The agy version of the seed run.
 * @property {string} seedJobId - The seed job that created the record.
 * @property {string} consentedAt - The consent time of the seed.
 * @property {string} createdAt - The creation time of the record.
 */

/**
 * The newest ledger record of a key.
 *
 * @typedef {object} LedgerLookup
 * @property {number} number - The newest number, or 0 when the key has no record.
 * @property {LedgerRecord | null} record - The newest record, or null when the key has none or it cannot be read.
 */

/**
 * The reader of checked records that the store uses; the state-root owner provides it.
 *
 * @typedef {object} RecordReader
 * @property {typeof import('./state.mjs').readChecked} readChecked - Reads one record without following a link, within a size bound and with a schema check.
 */

/** The default reader: the checked read of the state root. */
const DEFAULT_READER = Object.freeze({ readChecked });

/** The form of a transfer id: a plugin token of 32 lowercase hex characters. */
export const TRANSFER_ID = /^[0-9a-f]{32}$/;

const LEDGER_KEY = /^[0-9a-f]{32}$/;
const LEDGER_FILE = /^([1-9][0-9]{0,8})\.json$/;
const HEX64 = /^[0-9a-f]{64}$/;
// WHY: a transfer record holds counts and paths only, so a larger file is not one that the plugin wrote.
const RECORD_MAX_BYTES = 64 * 1024;

const transfersDir = (stateRoot, workspaceKey) => join(stateRoot, 'workspaces', workspaceKey, 'transfers');

const checkedId = (transferId) => {
  if (!TRANSFER_ID.test(transferId)) throw new Error('The transfer id is not a token of 32 hex characters.');
  return transferId;
};

const checkedKey = (key) => {
  if (!LEDGER_KEY.test(key)) throw new Error('The ledger key is not 32 hex characters.');
  return key;
};

const ensureDir = (dir) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;

const validPending = (transferId) => (value) =>
  isObject(value) &&
  value.transferId === transferId &&
  typeof value.sessionId === 'string' &&
  typeof value.sourceSessionId === 'string' &&
  typeof value.sourcePath === 'string' &&
  isCount(value.sourceBytes) &&
  typeof value.payloadDigest === 'string' &&
  HEX64.test(value.payloadDigest) &&
  typeof value.ledgerKey === 'string' &&
  LEDGER_KEY.test(value.ledgerKey) &&
  isCount(value.ledgerNumber) &&
  typeof value.fresh === 'boolean' &&
  isObject(value.destination) &&
  typeof value.destination.workspaceRoot === 'string' &&
  typeof value.destination.workspaceKey === 'string' &&
  isObject(value.counts) &&
  Number.isFinite(Date.parse(value.expiresAt)) &&
  typeof value.disclosureVersion === 'string';

const validConsent = (transferId) => (value) => isObject(value) && value.transferId === transferId && typeof value.at === 'string';

const validLedger = (key, number) => (value) =>
  isObject(value) && value.key === key && value.number === number && typeof value.conversationId === 'string';

const readValid = (reader, path, validate) => {
  const read = reader.readChecked(path, { maxBytes: RECORD_MAX_BYTES, validate });
  return read.status === 'valid' ? read.value : null;
};

/**
 * Derives the ledger key: the first 32 hex characters of the sha256 over the source session id, a NUL byte and the canonical workspace root.
 *
 * Neither part changes while a session grows, so a repeated transfer of a longer transcript finds its record.
 *
 * @param {string} sourceSessionId - The source session id.
 * @param {string} workspaceRoot - The canonical workspace root.
 * @returns {string} The ledger key.
 */
export const ledgerKey = (sourceSessionId, workspaceRoot) =>
  createHash('sha256').update(`${sourceSessionId}\u0000${workspaceRoot}`).digest('hex').slice(0, 32);

/**
 * Names the two pending files of a transfer.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} transferId - The transfer id.
 * @returns {{record: string, handoff: string}} The paths of the pending record and the pending handoff file.
 * @throws {Error} When the transfer id is not a token of 32 hex characters, so no id can name a path outside the folder.
 */
export const pendingPaths = (stateRoot, workspaceKey, transferId) => {
  const dir = join(transfersDir(stateRoot, workspaceKey), 'pending');
  const id = checkedId(transferId);
  return { record: join(dir, `${id}.json`), handoff: join(dir, `${id}.txt`) };
};

/**
 * Writes the pending handoff file and the pending record, each through an exclusive create with mode 0600.
 *
 * The handoff file comes first, so a pending record always names a written handoff file.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {PendingRecord} record - The pending record.
 * @param {string} handoffText - The whole seed prompt, exactly as agy receives it.
 * @returns {{record: string, handoff: string}} The paths of both files.
 * @throws {Error} When either file exists already or cannot be written.
 */
export const writePending = (stateRoot, workspaceKey, record, handoffText) => {
  const paths = pendingPaths(stateRoot, workspaceKey, record.transferId);
  ensureDir(join(transfersDir(stateRoot, workspaceKey), 'pending'));
  if (!createExclusive(paths.handoff, handoffText)) throw new Error('The pending handoff file of this transfer id exists already.');
  if (!createExclusive(paths.record, record)) throw new Error('The pending record of this transfer id exists already.');
  return paths;
};

/**
 * Reads a pending record as a regular file without following links, owned by the user, of bounded size and with a valid schema.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} transferId - The transfer id.
 * @param {RecordReader} [reader] - The checked reader; the state root's by default.
 * @returns {PendingRecord | null} The record, or null when it is missing, the id is malformed or the record fails a check.
 */
export const readPending = (stateRoot, workspaceKey, transferId, reader = DEFAULT_READER) =>
  TRANSFER_ID.test(transferId) ? readValid(reader, pendingPaths(stateRoot, workspaceKey, transferId).record, validPending(transferId)) : null;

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
 * Removes both pending files of a transfer; a missing file counts as removed.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} transferId - The transfer id.
 * @returns {string[]} The paths that the call removed.
 * @throws {Error} When the id is malformed or a present file cannot be removed.
 */
export const removePending = (stateRoot, workspaceKey, transferId) => {
  const paths = pendingPaths(stateRoot, workspaceKey, transferId);
  return [paths.handoff, paths.record].filter(unlinkIfPresent);
};

const consentPath = (stateRoot, workspaceKey, transferId) =>
  join(transfersDir(stateRoot, workspaceKey), 'consents', `${checkedId(transferId)}.json`);

/**
 * Creates the consent record of a transfer through an exclusive create.
 *
 * Two confirms of one transfer meet at this create, so exactly one of them launches a seed job.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {ConsentRecord} record - The consent record.
 * @returns {boolean} True when the call created the record, false when it existed.
 * @throws {Error} When the id is malformed or the record cannot be written.
 */
export const createConsent = (stateRoot, workspaceKey, record) => {
  const path = consentPath(stateRoot, workspaceKey, record.transferId);
  ensureDir(join(transfersDir(stateRoot, workspaceKey), 'consents'));
  return createExclusive(path, record);
};

/**
 * Reads the consent record of a transfer.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} transferId - The transfer id.
 * @param {RecordReader} [reader] - The checked reader; the state root's by default.
 * @returns {ConsentRecord | null} The record, or null when none exists, it fails a check or the id is malformed.
 */
export const readConsent = (stateRoot, workspaceKey, transferId, reader = DEFAULT_READER) =>
  TRANSFER_ID.test(transferId) ? readValid(reader, consentPath(stateRoot, workspaceKey, transferId), validConsent(transferId)) : null;

/**
 * Tells whether a consent file exists for a transfer, readable or not, so a damaged record still blocks a second confirm.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} transferId - The transfer id.
 * @param {RecordReader} [reader] - The checked reader; the state root's by default.
 * @returns {boolean} True when a consent file exists.
 * @throws {Error} When the id is malformed.
 */
export const consentExists = (stateRoot, workspaceKey, transferId, reader = DEFAULT_READER) =>
  reader.readChecked(consentPath(stateRoot, workspaceKey, transferId), { maxBytes: RECORD_MAX_BYTES }).status !== 'absent';

const ledgerDir = (stateRoot, workspaceKey, key) => join(transfersDir(stateRoot, workspaceKey), 'ledger', checkedKey(key));

const ledgerNumbers = (dir) => {
  try {
    return readdirSync(dir)
      .map((name) => LEDGER_FILE.exec(name)?.[1])
      .filter(Boolean)
      .map(Number);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

/**
 * Finds the newest ledger record of a key.
 *
 * The newest number counts even when its record fails a check, so a damaged record still stops a second seed.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} key - The ledger key.
 * @param {RecordReader} [reader] - The checked reader; the state root's by default.
 * @returns {LedgerLookup} The newest number and its record.
 * @throws {Error} When the key is malformed.
 */
export const newestLedgerRecord = (stateRoot, workspaceKey, key, reader = DEFAULT_READER) => {
  const dir = ledgerDir(stateRoot, workspaceKey, key);
  const number = Math.max(0, ...ledgerNumbers(dir));
  const record = number > 0 ? readValid(reader, join(dir, `${number}.json`), validLedger(key, number)) : null;
  return { number, record };
};

/**
 * Creates the ledger record with the number that the record names, through an exclusive create.
 *
 * Each number has one writer, so no lease guards the ledger. A taken number means that another
 * seed of the key won; the caller then keeps the conversation id in its result and prints the
 * clean command as text. The call never retries with another number.
 *
 * @param {string} stateRoot - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {LedgerRecord} record - The record, whose `number` is the newest number at the preview plus one.
 * @returns {boolean} True when the call created the record, false when the number was taken.
 * @throws {Error} When the key or the number is malformed or the record cannot be written.
 */
export const createLedgerRecord = (stateRoot, workspaceKey, record) => {
  if (!Number.isInteger(record.number) || record.number < 1) throw new Error('A ledger number is a positive integer.');
  const dir = ensureDir(ledgerDir(stateRoot, workspaceKey, record.key));
  return createExclusive(join(dir, `${record.number}.json`), record);
};
