// SPDX-License-Identifier: Apache-2.0
/** @file Reads and writes the gate files of a workspace in the state root. */

import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { SCHEMA_VERSION, createExclusive, writeAtomic } from './state.mjs';

/**
 * The gate switch of a workspace, `workspaces/<key>/gate.json`. It exists while the gate is on.
 *
 * @typedef {object} GateConfig
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} enabledAt - The enable time, ISO 8601; a re-enable starts new counters and lifts a suspension.
 * @property {string} disclosureVersion - The version of the gate disclosure that setup printed at enable.
 */

/**
 * The gate settings of a workspace, `workspaces/<key>/config.json`.
 *
 * @typedef {object} WorkspaceConfig
 * @property {number} schemaVersion - The schema version of the record.
 * @property {'block' | 'allow'} failurePolicy - What an infrastructure failure of a gate run decides; block when the file is absent or invalid.
 */

/**
 * A turn mark, `workspaces/<key>/gate/sessions/<session id>/marks/<n>.json`. The newest number is current.
 *
 * @typedef {object} TurnMark
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} head - The commit id of HEAD, or the empty tree of an unborn branch.
 * @property {import('./gate-window.mjs').PathState[]} paths - The type and digest of each changed or untracked path.
 * @property {boolean} partial - Whether the digests stopped at their path or byte budget.
 * @property {string} at - The time of the snapshot.
 * @property {string} writer - SessionStart, setup, Stop, or `inherited from <session id> mark <n>`.
 */

/**
 * One counted block since the last ALLOW.
 *
 * @typedef {object} BlockHash
 * @property {string} hash - The window hash of the blocked window.
 * @property {'verdict' | 'policy'} source - Whether a BLOCK verdict or the failure policy blocked.
 */

/**
 * The circuit breaker of a session.
 *
 * @typedef {object} BreakerState
 * @property {'closed' | 'open' | 'half-open'} state - The breaker state; an open breaker past its cool-down acts as half-open.
 * @property {string | null} openedAt - The time of the failure that opened the breaker, or null while closed.
 * @property {number} cooldownMs - The current cool-down: 5 min at the first opening, doubled at each reopening, at most 30 min.
 * @property {string | null} [failureClass] - The class of the failure that opened the breaker, for the notice; null while closed.
 */

/**
 * The newest decision of the session.
 *
 * @typedef {object} LastDecision
 * @property {'allow' | 'block' | 'none'} decision - The Stop decision.
 * @property {string} source - What decided, as the gate decision names it.
 * @property {string | null} failureClass - The class of a failure, or null.
 * @property {string | null} jobId - The gate job id, or null.
 * @property {string | null} windowHash - The window hash, or null.
 * @property {string} at - The decision time.
 */

/**
 * A session state, `workspaces/<key>/gate/sessions/<session id>/states/<n>.json`. The newest number is current.
 *
 * @typedef {object} GateSessionState
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} enabledAt - The enable time that the state belongs to; a state of another enable time counts as empty.
 * @property {number} blockCount - The consecutive blocks since the last ALLOW, at most 3.
 * @property {BlockHash[]} blockHashes - The counted blocks since the last ALLOW, at most 3.
 * @property {string[]} findings - The reasons of the newest three verdict blocks since the last ALLOW, each cut to 1,000 characters.
 * @property {BreakerState} breaker - The circuit breaker.
 * @property {string[]} noticesShown - The ids of the once-per-session notices that a Stop already showed.
 * @property {LastDecision | null} lastDecision - The newest decision, or null in an empty state.
 */

/**
 * A suspension after a profile breach, `workspaces/<key>/gate/suspended-<enable time in ms>.json`.
 *
 * @typedef {object} Suspension
 * @property {number} schemaVersion - The schema version of the record.
 * @property {string} enabledAt - The enable time that the suspension applies to.
 * @property {string} jobId - The gate job that breached the profile.
 * @property {string} failureClass - The breach class: `read_only_violation` or `outside_read`.
 * @property {string} at - The time of the breach.
 */

/**
 * The read of one gate file. The reader opens it without following links and accepts only a regular file of at most 64 KiB that the user owns and whose fields pass the schema.
 *
 * @template T
 * @typedef {object} GateFileRead
 * @property {'absent' | 'invalid' | 'valid'} status - The result of the checks.
 * @property {T | null} value - The record when valid, else null.
 * @property {string | null} problem - The fixed label of the failed check, such as `link`, `not_regular`, `owner`, `size`, `parse` or `schema`; null otherwise.
 */

/** The size bound of every gate file except the turn marks, in bytes. */
export const GATE_FILE_MAX_BYTES = 64 * 1024;

// WHY: a mark holds up to 2,000 path digests, which exceed the bound of the small gate files.
/** The size bound of a turn mark, in bytes. */
export const MARK_MAX_BYTES = 2 * 1024 * 1024;

const POSIX = process.platform !== 'win32';
const NUMBERED = /^([1-9]\d{0,8})\.json$/;
const PATH_TYPES = new Set(['file', 'link', 'missing', 'other']);
const BREAKER_STATES = new Set(['closed', 'open', 'half-open']);
const DECISIONS = new Set(['allow', 'block', 'none']);
const KEPT_FILES = 2;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';
const isNullableString = (value) => value === null || isString(value);
const isTime = (value) => isString(value) && !Number.isNaN(Date.parse(value));
const isCount = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
const isVersion = (record) => isObject(record) && record.schemaVersion === SCHEMA_VERSION;

const isGateConfig = (record) => isVersion(record) && isTime(record.enabledAt) && isString(record.disclosureVersion) && record.disclosureVersion.length > 0 && record.disclosureVersion.length <= 64;

const isWorkspaceConfig = (record) => isVersion(record) && (record.failurePolicy === 'block' || record.failurePolicy === 'allow');

const isPathState = (entry) => isObject(entry) && isString(entry.path) && entry.path !== '' && PATH_TYPES.has(entry.type) && isNullableString(entry.digest);

const isTurnMark = (record) =>
  isVersion(record) && isString(record.head) && Array.isArray(record.paths) && record.paths.every(isPathState) && typeof record.partial === 'boolean' && isTime(record.at) && isString(record.writer);

const isBreaker = (breaker) =>
  isObject(breaker) &&
  BREAKER_STATES.has(breaker.state) &&
  (breaker.openedAt === null || isTime(breaker.openedAt)) &&
  Number.isInteger(breaker.cooldownMs) &&
  breaker.cooldownMs > 0 &&
  (breaker.failureClass === undefined || isNullableString(breaker.failureClass));

const isLastDecision = (decision) =>
  decision === null ||
  (isObject(decision) &&
    DECISIONS.has(decision.decision) &&
    isString(decision.source) &&
    isNullableString(decision.failureClass) &&
    isNullableString(decision.jobId) &&
    isNullableString(decision.windowHash) &&
    isTime(decision.at));

const isSessionState = (record) =>
  isVersion(record) &&
  isString(record.enabledAt) &&
  isCount(record.blockCount, 3) &&
  Array.isArray(record.blockHashes) &&
  record.blockHashes.length <= 3 &&
  record.blockHashes.every((entry) => isObject(entry) && isString(entry.hash) && (entry.source === 'verdict' || entry.source === 'policy')) &&
  Array.isArray(record.findings) &&
  record.findings.length <= 3 &&
  record.findings.every((finding) => isString(finding) && finding.length <= 1000) &&
  isBreaker(record.breaker) &&
  Array.isArray(record.noticesShown) &&
  record.noticesShown.every(isString) &&
  isLastDecision(record.lastDecision);

const isSuspension = (record) => isVersion(record) && isTime(record.enabledAt) && isString(record.jobId) && isString(record.failureClass) && isTime(record.at);

const outcome = (status, value = null, problem = null) => ({ status, value, problem });

const openNoFollow = (path) => {
  // SAFETY: O_NOFOLLOW makes the open fail on a link; on Windows, where the flag is missing, the fstat check below still rejects a non-regular file.
  // WHY: O_NONBLOCK keeps the open of a FIFO from waiting for a writer, so the fstat check can refuse it.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  return openSync(path, flags);
};

const readBounded = (fd, size) => {
  const buffer = Buffer.alloc(size);
  const read = readSync(fd, buffer, 0, size, 0);
  return buffer.subarray(0, read).toString('utf8');
};

const openProblem = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return outcome('absent');
  if (error.code === 'ELOOP' || error.code === 'EMLINK') return outcome('invalid', null, 'link');
  return outcome('invalid', null, 'not_regular');
};

/**
 * Reads one gate file under the trust checks: no link, a regular file, the user as owner, the size bound and the schema.
 *
 * @param {string} path - The file path.
 * @param {(record: unknown) => boolean} valid - The schema check of the record.
 * @param {number} [maxBytes] - The size bound in bytes.
 * @returns {GateFileRead<any>} The read.
 */
export const readGateFile = (path, valid, maxBytes = GATE_FILE_MAX_BYTES) => {
  const opened = (() => {
    try {
      return { fd: openNoFollow(path), failed: null };
    } catch (error) {
      return { fd: null, failed: openProblem(error) };
    }
  })();
  if (opened.failed) return opened.failed;
  const { fd } = opened;
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return outcome('invalid', null, 'not_regular');
    if (POSIX && stats.uid !== process.getuid()) return outcome('invalid', null, 'owner');
    if (stats.size > maxBytes) return outcome('invalid', null, 'size');
    const parsed = (() => {
      try {
        return { ok: true, value: JSON.parse(readBounded(fd, stats.size)) };
      } catch {
        return { ok: false };
      }
    })();
    if (!parsed.ok) return outcome('invalid', null, 'parse');
    return valid(parsed.value) ? outcome('valid', parsed.value) : outcome('invalid', null, 'schema');
  } finally {
    closeSync(fd);
  }
};

const workspaceDir = (root, workspaceKey) => join(root, 'workspaces', workspaceKey);
const sessionDir = (root, workspaceKey, sessionId) => join(workspaceDir(root, workspaceKey), 'gate', 'sessions', sessionId);
const marksDir = (root, workspaceKey, sessionId) => join(sessionDir(root, workspaceKey, sessionId), 'marks');
const statesDir = (root, workspaceKey, sessionId) => join(sessionDir(root, workspaceKey, sessionId), 'states');

const ensureDir = (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 });

/**
 * Lists the numbers of the numbered records of a folder, newest first.
 *
 * @param {string} dir - The folder.
 * @returns {number[]} The numbers in descending order; empty when the folder is missing.
 */
const numbersIn = (dir) => {
  try {
    return readdirSync(dir)
      .map((name) => NUMBERED.exec(name)?.[1])
      .filter(Boolean)
      .map(Number)
      .sort((a, b) => b - a);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

/**
 * Reads `gate.json` of a workspace under the trust checks.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @returns {GateFileRead<GateConfig>} The read.
 */
export const readGate = (root, workspaceKey) => readGateFile(join(workspaceDir(root, workspaceKey), 'gate.json'), isGateConfig);

/**
 * Writes `gate.json` of a workspace whole through an atomic replace, without a prior read.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {GateConfig} config - The record.
 * @returns {string} The path of the written file.
 * @throws {Error} When the record fails its schema or the write fails.
 */
export const writeGate = (root, workspaceKey, config) => {
  if (!isGateConfig(config)) throw new Error('The gate record does not match its schema.');
  ensureDir(workspaceDir(root, workspaceKey));
  const path = join(workspaceDir(root, workspaceKey), 'gate.json');
  writeAtomic(path, config);
  return path;
};

/**
 * Removes `gate.json` of a workspace, which turns the gate off.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @returns {boolean} True when a file was removed, false when none existed.
 * @throws {Error} When the removal fails for another reason than a missing file.
 */
export const removeGate = (root, workspaceKey) => {
  try {
    unlinkSync(join(workspaceDir(root, workspaceKey), 'gate.json'));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

/**
 * Reads `config.json` of a workspace under the trust checks.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @returns {GateFileRead<WorkspaceConfig>} The read; an absent or invalid file means the policy block.
 */
export const readConfig = (root, workspaceKey) => readGateFile(join(workspaceDir(root, workspaceKey), 'config.json'), isWorkspaceConfig);

/**
 * Writes `config.json` of a workspace whole through an atomic replace, without a prior read.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {WorkspaceConfig} config - The record.
 * @returns {string} The path of the written file.
 * @throws {Error} When the record fails its schema or the write fails.
 */
export const writeConfig = (root, workspaceKey, config) => {
  if (!isWorkspaceConfig(config)) throw new Error('The workspace configuration does not match its schema.');
  ensureDir(workspaceDir(root, workspaceKey));
  const path = join(workspaceDir(root, workspaceKey), 'config.json');
  writeAtomic(path, config);
  return path;
};

const suspensionPath = (root, workspaceKey, enabledAt) => join(workspaceDir(root, workspaceKey), 'gate', `suspended-${Date.parse(enabledAt)}.json`);

/**
 * Reads the suspension of one enable time.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} enabledAt - The enable time of `gate.json`.
 * @returns {GateFileRead<Suspension>} The read; only a valid suspension of that enable time suspends the gate.
 */
export const readSuspension = (root, workspaceKey, enabledAt) =>
  readGateFile(suspensionPath(root, workspaceKey, enabledAt), (record) => isSuspension(record) && Date.parse(record.enabledAt) === Date.parse(enabledAt));

/**
 * Creates the suspension of the current enable time through an exclusive create.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {Suspension} suspension - The record.
 * @returns {boolean} True when this call created it, false when it already existed.
 * @throws {Error} When the record fails its schema or the write fails.
 */
export const createSuspension = (root, workspaceKey, suspension) => {
  if (!isSuspension(suspension)) throw new Error('The suspension record does not match its schema.');
  ensureDir(join(workspaceDir(root, workspaceKey), 'gate'));
  return createExclusive(suspensionPath(root, workspaceKey, suspension.enabledAt), suspension);
};

/**
 * Reads the newest turn mark of a session in a workspace.
 *
 * An invalid newest mark counts as no mark, so the window falls back to every uncommitted change
 * and loses no edit.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} sessionId - The checked session id.
 * @returns {{number: number, mark: TurnMark} | null} The newest mark with its number, or null when the session has none or the newest is invalid.
 */
export const readNewestMark = (root, workspaceKey, sessionId) => {
  const [newest] = numbersIn(marksDir(root, workspaceKey, sessionId));
  if (newest === undefined) return null;
  const read = readGateFile(join(marksDir(root, workspaceKey, sessionId), `${newest}.json`), isTurnMark, MARK_MAX_BYTES);
  return read.status === 'valid' ? { number: newest, mark: read.value } : null;
};

/**
 * Creates one turn mark under an explicit number through an exclusive create.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} sessionId - The checked session id.
 * @param {number} number - The number of the mark.
 * @param {TurnMark} mark - The mark.
 * @returns {boolean} True when this call created the mark, false when the number was taken.
 * @throws {Error} When the mark fails its schema or the write fails.
 */
export const createMarkNumbered = (root, workspaceKey, sessionId, number, mark) => {
  if (!isTurnMark(mark)) throw new Error('The turn mark does not match its schema.');
  ensureDir(marksDir(root, workspaceKey, sessionId));
  return createExclusive(join(marksDir(root, workspaceKey, sessionId), `${number}.json`), mark);
};

/**
 * Creates the next numbered turn mark of a session through an exclusive create.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} sessionId - The checked session id.
 * @param {TurnMark} mark - The mark.
 * @returns {number} The number of the created mark.
 * @throws {Error} When the mark fails its schema, the write fails, or no free number exists after 100 attempts.
 */
export const createMark = (root, workspaceKey, sessionId, mark) => {
  const first = (numbersIn(marksDir(root, workspaceKey, sessionId))[0] ?? 0) + 1;
  const attempt = (number) => {
    if (number > first + 100) throw new Error('No free turn mark number.');
    return createMarkNumbered(root, workspaceKey, sessionId, number, mark) ? number : attempt(number + 1);
  };
  return attempt(first);
};

/**
 * Reads the newest session state of a session in a workspace.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} sessionId - The checked session id.
 * @returns {{number: number, read: GateFileRead<GateSessionState>}} The newest number, 0 without a state, and its read; an invalid state counts as empty.
 */
export const readNewestState = (root, workspaceKey, sessionId) => {
  const [newest] = numbersIn(statesDir(root, workspaceKey, sessionId));
  if (newest === undefined) return { number: 0, read: outcome('absent') };
  return { number: newest, read: readGateFile(join(statesDir(root, workspaceKey, sessionId), `${newest}.json`), isSessionState) };
};

/**
 * Creates one session state under the number that the caller expects, through an exclusive create.
 *
 * The number is the newest number that the Stop entry read plus 1. A taken number means that
 * another Stop wrote a state from the same predecessor, so this update drops instead of taking
 * the next free number.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} sessionId - The checked session id.
 * @param {number} number - The expected number.
 * @param {GateSessionState} state - The state.
 * @returns {boolean} True when this call created the state, false when the number was taken.
 * @throws {Error} When the state fails its schema or the write fails.
 */
export const createGateState = (root, workspaceKey, sessionId, number, state) => {
  if (!isSessionState(state)) throw new Error('The gate session state does not match its schema.');
  ensureDir(statesDir(root, workspaceKey, sessionId));
  return createExclusive(join(statesDir(root, workspaceKey, sessionId), `${number}.json`), state);
};

const removeOlder = (dir) =>
  numbersIn(dir)
    .slice(KEPT_FILES)
    .map((number) => join(dir, `${number}.json`))
    .filter((path) => {
      try {
        unlinkSync(path);
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    });

/**
 * Removes the marks and the session states of a session that are older than the newest two of each.
 *
 * @param {string} root - The opened state root.
 * @param {string} workspaceKey - The workspace key.
 * @param {string} sessionId - The checked session id.
 * @returns {string[]} The removed paths.
 */
export const pruneSessionFiles = (root, workspaceKey, sessionId) => [
  ...removeOlder(marksDir(root, workspaceKey, sessionId)),
  ...removeOlder(statesDir(root, workspaceKey, sessionId)),
];

/** The schema checks of the gate records, for the writers and the tests. */
export const VALIDATORS = Object.freeze({
  gate: isGateConfig,
  config: isWorkspaceConfig,
  mark: isTurnMark,
  state: isSessionState,
  suspension: isSuspension,
});
