// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Owns the state root: its checks, its folder layout and every write discipline of its records. */

import { randomBytes, randomInt } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  appendFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import process from 'node:process';

/** The identifier that the root marker of this plugin holds. */
export const ROOT_MARKER_ID = 'agycc-state-root';

/** The schema version of every record that the plugin writes. */
export const SCHEMA_VERSION = 1;

const POSIX = process.platform !== 'win32';
const RETRY_DELAY_MS = 50;
const NUMBERED_ATTEMPTS = 16;
const JOB_ID = /^[A-Za-z0-9-]{1,80}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JOB_ID_PREFIXES = new Set(['review', 'task', 'gate', 'seed']);
// WHY: the random part of a job id holds 6 base-36 characters.
const JOB_ID_RANDOM_RANGE = 36 ** 6;
const TEMPORARY_NAME = /^\..+\.\d+-[0-9a-f]{8}\.tmp$/;
const SMALL_RECORD_BYTES = 256 * 1024;
/** The size bound of `result.json` that every reader applies; the worker writes no larger record. */
export const RESULT_RECORD_BYTES = 16 * 1024 * 1024;
const REAP_ATTEMPT_NAME = /^reap-attempt-(\d+)\.json$/;
const TRANSIENT_OPEN_ERRORS = new Set(['EACCES', 'EPERM', 'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE']);
const WRITE_REFUSALS = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * Checks whether a write was refused by the filesystem or sandbox.
 *
 * @param {unknown} error - The error from the attempted write.
 * @returns {boolean} Whether the caller can defer the write.
 */
export const isWriteRefused = (error) => WRITE_REFUSALS.has(error?.code);

/**
 * A typed failure of a state-root operation.
 *
 * @typedef {{type: string, message: string, missing?: boolean}} StateError
 */

/**
 * The checked read of one record, which tells a missing record apart from an unreadable one.
 *
 * @typedef {object} RecordRead
 * @property {'absent' | 'invalid' | 'valid'} status - Absent when no file has the name; invalid when a check or the parse failed after one retry; valid otherwise.
 * @property {any} value - The parsed record when valid, else null.
 * @property {string | null} problem - The fixed label of the failed check: `link`, `not_regular`, `owner`, `size`, `open`, `parse` or `schema`; null otherwise.
 */

const failure = (type, message, extra = {}) => ({ ok: false, error: { type, message, ...extra } });

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const notDotName = (name) => !name.startsWith('.');

const readdirOrEmpty = (dir) => {
  try {
    return readdirSync(dir).filter(notDotName);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
};

const temporaryPath = (path) => join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);

const serialize = (value) => (typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);

const writeFlushed = (path, value) => {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, serialize(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const unlinkQuietly = (path) => {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

// WHY: a rename or a link is durable only once its folder entry reaches the disk; Windows offers no folder flush.
const flushFolder = (dir) => {
  if (!POSIX) return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const cacheLocation = (pluginRoot) => {
  const parts = [...pluginRoot.matchAll(POSIX ? /[^/]+/g : /[^\\/]+/g)];
  const endsInAgyCache = parts.at(-4)?.[0] === 'cache' && parts.at(-2)?.[0] === 'agy';
  const installedAt = endsInAgyCache ? parts.length - 5 : parts.findLastIndex(([name], index) =>
    name === 'plugins' && parts[index + 1]?.[0] === 'cache' && index + 3 < parts.length,
  );
  const plugins = parts[installedAt];
  if (plugins?.[0] === 'plugins') {
    return {
      pluginsFolder: pluginRoot.slice(0, plugins.index + plugins[0].length),
      marketplace: parts[installedAt + 2][0],
    };
  }
  return endsInAgyCache ? { pluginsFolder: null, marketplace: parts.at(-3)[0] } : null;
};

const dataNameFor = (cache) => (cache ? { exact: `agy@${cache.marketplace}`.replace(/[^A-Za-z0-9_-]/gu, '-') } : { prefix: 'agy-' });

const realFolder = (folder) => {
  try {
    return realpathSync.native(folder);
  } catch (error) {
    const parent = dirname(folder);
    if (error.code !== 'ENOENT' || parent === folder) throw error;
    return join(realFolder(parent), basename(folder));
  }
};

/**
 * Checks the `--state-root` argument before the caller can write state.
 *
 * A cached plugin requires the data-folder name derived from `agy@<marketplace>`. Other plugins require the `agy-` prefix.
 *
 * @param {string | undefined} stateRoot - The argument value.
 * @param {string} pluginRoot - The plugin root of the running companion.
 * @returns {{ok: true} | {ok: false, error: StateError}} The verdict.
 */
export const checkStateRootArgument = (stateRoot, pluginRoot) => {
  if (!stateRoot) return failure('invalid_state_root', 'The --state-root argument is missing.');
  if (stateRoot.includes('$')) return failure('invalid_state_root', 'The --state-root argument is not substituted.');
  if (!isAbsolute(stateRoot)) return failure('invalid_state_root', 'The --state-root argument is not an absolute path.');
  if (basename(stateRoot) !== 'state') return failure('invalid_state_root', 'The --state-root argument must name the state folder of the plugin data folder.');
  const dataFolder = dirname(stateRoot);
  const dataName = basename(dataFolder);
  const cache = cacheLocation(pluginRoot);
  const expected = dataNameFor(cache);
  const matches = expected.exact ? dataName === expected.exact : dataName.startsWith(expected.prefix);
  if (!matches) {
    return failure('invalid_state_root', `The data folder ${dataName || '(none)'} does not belong to this plugin.`);
  }
  try {
    // WHY: a trailing separator makes lstat follow a directory link on its last component.
    const stateFolder = stateRoot.replace(POSIX ? /\/+$/ : /[\\/]+$/, '');
    const cacheParent = cache?.pluginsFolder ? realFolder(join(cache.pluginsFolder, 'data')) : null;
    // WHY: record paths built with join also resolve dot segments lexically.
    for (const folder of new Set([stateFolder, normalize(stateFolder)])) {
      const data = dirname(folder);
      if (lstatOrNull(data)?.isSymbolicLink() || lstatOrNull(folder)?.isSymbolicLink()) {
        return failure('invalid_state_root', 'The plugin data folder and its state folder cannot be symbolic links.');
      }
      if (cacheParent && realFolder(dirname(data)) !== cacheParent) {
        return failure('invalid_state_root', `The data folder ${dataFolder} does not belong to this plugin cache.`);
      }
    }
  } catch (error) {
    return failure('invalid_state_root', `The state root could not be checked (${error.code ?? 'UNKNOWN'}).`);
  }
  return { ok: true };
};

const ownershipError = (stats) => {
  if (!stats.isDirectory() || stats.isSymbolicLink()) return 'The state root is not a plain folder.';
  if (!POSIX) return null;
  if (stats.uid !== process.getuid()) return 'The state root belongs to another user.';
  // WHY: job records and gate files steer unsandboxed processes, so no other user may read or write them.
  if ((stats.mode & 0o077) !== 0) return 'The state root grants access to other users; it needs mode 0700.';
  return null;
};

const createRootFolder = (root) => {
  mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return;
  }
  // WHY: the process umask can narrow the mode of mkdir, never widen it, so chmod states it exactly.
  if (POSIX) chmodSync(root, 0o700);
};

/**
 * Opens the state root after its checks, and creates it with its marker when asked.
 *
 * The root must be a plain folder of the current user with mode 0700 on POSIX, and its marker
 * must hold the identifier of this plugin.
 *
 * @param {string} root - The absolute state-root path.
 * @param {{create: boolean}} options - Whether a missing root is created.
 * @returns {{ok: true, root: string} | {ok: false, error: StateError}} The opened root, or the reason it is refused.
 */
export const openRoot = (root, { create }) => {
  if (!lstatOrNull(root)) {
    if (!create) return failure('invalid_state_root', 'The state root does not exist yet.', { missing: true });
    createRootFolder(root);
  }
  const problem = ownershipError(lstatSync(root));
  if (problem) return failure('invalid_state_root', problem);
  const markerPath = join(root, 'root.json');
  if (create && !lstatOrNull(markerPath)) createExclusive(markerPath, { id: ROOT_MARKER_ID, schemaVersion: SCHEMA_VERSION });
  // WHY: hooks act on the opened root, so its marker reads under the reader checks: no link, a regular file of the user within the size bound.
  const marker = readChecked(markerPath, { maxBytes: SMALL_RECORD_BYTES, validate: (value) => value?.id === ROOT_MARKER_ID });
  if (marker.status !== 'valid') return failure('invalid_state_root', 'The state root marker does not identify this plugin.');
  return { ok: true, root };
};

/**
 * Tests that the state root accepts a create, a rename and a delete.
 *
 * @param {string} root - The opened state root.
 * @returns {{ok: true} | {ok: false, error: StateError}} The verdict; a refusal has the type `sandbox_retry`.
 */
export const probeWritable = (root) => {
  const first = join(root, `.probe-${process.pid}-${randomBytes(4).toString('hex')}`);
  const second = `${first}-renamed`;
  try {
    writeFlushed(first, '');
    renameSync(first, second);
    unlinkSync(second);
    return { ok: true };
  } catch (error) {
    return failure(
      'sandbox_retry',
      `sandbox_retry: the state folder ${root} refused a write (${error.code ?? error.message}). ` +
        'Possible causes: a sandbox that a source the plugin cannot read enables, another sandbox, or folder permissions. ' +
        'The call stopped at the write check and changed nothing.',
    );
  }
};

const renameOver = (temporary, path) => {
  const attempt = (left) => {
    try {
      renameSync(temporary, path);
    } catch (error) {
      // WHY: on Windows a scanner can hold the target briefly and the rename then fails with EACCES or EPERM.
      if (left > 0 && !POSIX && (error.code === 'EACCES' || error.code === 'EPERM')) {
        sleepSync(RETRY_DELAY_MS);
        return attempt(left - 1);
      }
      unlinkQuietly(temporary);
      throw error;
    }
    return undefined;
  };
  attempt(5);
};

/**
 * Replaces a record atomically through a flushed temporary file and a rename.
 *
 * The temporary file `.<name>.<pid>-<8 hex>.tmp` sits in the folder of the record, so readers that
 * skip dot names never see it.
 *
 * @param {string} path - The record path.
 * @param {unknown} value - The record content: a string, or a value stored as JSON.
 * @returns {void}
 * @throws {Error} When the write or the rename fails after the bounded Windows retry.
 */
export const writeAtomic = (path, value) => {
  const temporary = temporaryPath(path);
  writeFlushed(temporary, value);
  renameOver(temporary, path);
};

/**
 * Creates a record only when no record of that name exists, with complete content from the start.
 *
 * The function links a flushed temporary file to the record name, so a reader never sees a partial
 * record. A link error other than EEXIST, as on a file system without hard links, falls back to a
 * plain exclusive create of the whole record, which also fails on an existing name.
 *
 * @param {string} path - The record path.
 * @param {unknown} value - The record content: a string, or a value stored as JSON.
 * @returns {boolean} True when this call created the record, false when it existed.
 * @throws {Error} When the write fails for another reason.
 */
export const createExclusive = (path, value) => {
  const temporary = temporaryPath(path);
  writeFlushed(temporary, value);
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    return createPlain(path, value);
  } finally {
    unlinkQuietly(temporary);
  }
};

const createPlain = (path, value) => {
  try {
    writeFlushed(path, value);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
};

/**
 * Appends one line to a log or event file when the line fits within the cap of the file.
 *
 * The function appends the line with its line break only when the file then stays at or below the
 * cap, so the file never passes its cap and holds only whole lines. A refused line leaves the file
 * unchanged, and a later line that fits still lands.
 *
 * @param {string} path - The file path.
 * @param {string} line - The line without its line break.
 * @param {number} capBytes - The size in bytes that the file never exceeds.
 * @returns {boolean} True when the line was appended; false when it would carry the file past its cap.
 */
export const appendLine = (path, line, capBytes) => {
  const text = `${line}\n`;
  const size = lstatOrNull(path)?.size ?? 0;
  if (size + Buffer.byteLength(text) > capBytes) return false;
  appendFileSync(path, text, { mode: 0o600 });
  return true;
};

/**
 * Reads a JSON record, retrying once after 50 ms when the content does not parse.
 *
 * @param {string} path - The record path.
 * @returns {any} The parsed record, or undefined when it is missing or still unreadable after the retry.
 */
export const readRecord = (path) => {
  const attempt = (retry) => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || !retry) return undefined;
      sleepSync(RETRY_DELAY_MS);
      return attempt(false);
    }
  };
  return attempt(true);
};

/**
 * Tells whether a record or folder exists.
 *
 * @param {string} path - The path.
 * @returns {boolean} True when the path exists.
 */
export const exists = (path) => lstatOrNull(path) !== null;

/**
 * Returns the folder of a workspace and creates it with its record when it is missing.
 *
 * @param {string} root - The opened state root.
 * @param {{key: string, root: string}} workspace - The workspace key and its canonical root.
 * @returns {string} The workspace folder.
 */
export const ensureWorkspace = (root, workspace) => {
  const dir = join(root, 'workspaces', workspace.key);
  mkdirSync(join(dir, 'jobs'), { recursive: true, mode: 0o700 });
  createExclusive(join(dir, 'workspace.json'), { schemaVersion: SCHEMA_VERSION, root: workspace.root });
  return dir;
};

/**
 * Tells whether a job id has the form the plugin creates, so it can name a folder safely.
 *
 * @param {string} id - The job id.
 * @returns {boolean} True for a well-formed id.
 */
export const isJobId = (id) => JOB_ID.test(id);

/**
 * Tells whether a session id can name a session folder safely: a UUID in lowercase.
 *
 * Callers pass the canonical form, so one session keeps one folder and one owner value.
 *
 * @param {string} id - The session id.
 * @returns {boolean} True for a lowercase UUID.
 */
export const isSessionId = (id) => typeof id === 'string' && SESSION_ID.test(id);

/**
 * Draws a new job id `<prefix>-<time>-<random>`.
 *
 * The time is the creation time in milliseconds in base 36, so ids sort by creation within one
 * length of the time part. The random part holds 6 base-36 characters. A caller that meets an
 * existing folder or ticket of the id draws again.
 *
 * @param {'review' | 'task' | 'gate' | 'seed'} kind - The id prefix: review for reviews and adversarial reviews, task for rescue, gate and seed.
 * @param {number} [nowMs] - The creation time in epoch milliseconds; the current time by default.
 * @returns {string} The job id.
 * @throws {Error} When the prefix is not one of the four job-id prefixes.
 */
export const newJobId = (kind, nowMs = Date.now()) => {
  if (!JOB_ID_PREFIXES.has(kind)) throw new Error(`No job-id prefix ${kind} exists.`);
  return `${kind}-${nowMs.toString(36)}-${randomInt(JOB_ID_RANDOM_RANGE).toString(36).padStart(6, '0')}`;
};

/**
 * Lists the job folders of one workspace, or of every workspace.
 *
 * @param {string} root - The opened state root.
 * @param {{workspaceKey?: string}} [filter] - The workspace to list; all workspaces when absent.
 * @returns {{id: string, dir: string, workspaceKey: string}[]} The job folders.
 */
export const listJobs = (root, { workspaceKey } = {}) => {
  const keys = workspaceKey ? [workspaceKey] : readdirOrEmpty(join(root, 'workspaces'));
  return keys.flatMap((key) =>
    readdirOrEmpty(join(root, 'workspaces', key, 'jobs')).map((id) => ({
      id,
      dir: join(root, 'workspaces', key, 'jobs', id),
      workspaceKey: key,
    })),
  );
};

/**
 * Finds the folder of a job in any workspace.
 *
 * @param {string} root - The opened state root.
 * @param {string} jobId - The job id.
 * @returns {string | undefined} The job folder, or undefined when no workspace holds the job.
 */
export const findJobDir = (root, jobId) => {
  if (!isJobId(jobId)) return undefined;
  return readdirOrEmpty(join(root, 'workspaces'))
    .map((key) => join(root, 'workspaces', key, 'jobs', jobId))
    .find((dir) => lstatOrNull(dir)?.isDirectory());
};

const idTimeMs = (id) => {
  const parts = id.split('-');
  const time = parts.length >= 3 ? parts[parts.length - 2] : '';
  const value = /^[0-9a-z]{1,11}$/.test(time) ? Number.parseInt(time, 36) : Number.NaN;
  return Number.isSafeInteger(value) ? value : null;
};

const folderTimeMs = (dir) => lstatOrNull(dir)?.mtimeMs ?? 0;

// WHY: a folder whose request.json is not written yet exists only since its own create; the time in a ticketed id names the minting, which can lie long before.
const creationMs = (dir, id, request) => Date.parse(request?.createdAt ?? '') || folderTimeMs(dir) || idTimeMs(id);

/**
 * Reads job records and distinguishes damaged outcome and worker evidence from absent files.
 *
 * WHY: the reaper needs the kind even for large requests and every available worker identity.
 * Only the result must fit the status reader's bound. Direct opens work without a folder listing.
 * INVARIANT: each worker pid is a positive integer so repeated reads of the same pid compare equal.
 *
 * @param {string} dir - The job folder.
 * @param {string} id - The job id.
 * @returns {import('./job-control.mjs').JobRecords} The records, unreadable names and creation time.
 */
export const readJobRecords = (dir, id) => {
  const request = readRecord(join(dir, 'request.json'));
  const unreadable = [];
  const checked = {};
  const positivePid = (pid) => Number.isInteger(pid) && pid > 0;
  for (const key of ['state', 'launch', 'result']) {
    const { name, maxBytes, validate: validRecord } = JOB_FILE_CHECKS[key];
    const validate = (value) => {
      if (!validRecord(value)) return false;
      if (key === 'launch') return positivePid(value.workerPid);
      if (key === 'state' && Object.hasOwn(value, 'worker')) return positivePid(value.worker?.pid);
      return true;
    };
    try {
      const read = readChecked(join(dir, name), { maxBytes: key === 'result' ? maxBytes : Infinity, validate });
      if (read.status === 'absent') continue;
      if (read.status === 'valid') {
        checked[key] = read.value;
        continue;
      }
    } catch {
      // WHY: a descriptor can fail even after a successful open, leaving the same uncertainty.
    }
    unreadable.push(name);
  }
  return {
    id,
    request,
    state: checked.state,
    launch: checked.launch,
    result: checked.result,
    unreadable,
    reap: readRecord(join(dir, 'reap.json')),
    cancel: readRecord(join(dir, 'cancel.json')),
    gateDecision: readRecord(join(dir, 'gate-decision.json')),
    // WHY: a folder whose request.json is still missing has only its own modification time as a creation fact; a folder that a prune moved away after the listing has none and reads 0.
    createdMs: Date.parse(request?.createdAt ?? '') || quietLstat(dir)?.mtimeMs || 0,
  };
};

// WHY: these entries leave a job folder at its terminal state: the copies of sent text, the probe folder and the raw logs that the masked copies replace.
const TERMINAL_TRANSIENT_ENTRIES = new Set(['context', 'probe', 'message.txt', 'handoff.txt', 'prompt.ndjson', 'agy.log', 'probe.log', 'probe-denied.log']);

const quietLstat = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

const entryNames = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const treeBytes = (path) => {
  const stats = quietLstat(path);
  if (stats?.isFile()) return stats.size;
  if (!stats?.isDirectory()) return 0;
  return entryNames(path).reduce((total, name) => total + treeBytes(join(path, name)), 0);
};

/**
 * Measures the size that a job folder keeps after its terminal state, for the size bound of the prune.
 *
 * The walk sums the sizes of the regular files under the folder and follows no link. It leaves out
 * the entries that leave the folder at the terminal state: the sent-text copies `context/`,
 * `message.txt`, `handoff.txt` and `prompt.ndjson`, the `probe/` folder and the raw logs `agy.log`
 * and `probe.log`. An entry that vanishes or cannot be read during the walk counts as empty, so
 * the measure never fails a terminal write.
 *
 * @param {string} dir - The job folder.
 * @returns {number} The size in bytes; 0 for a missing folder or a path that is no folder.
 */
export const jobFolderBytes = (dir) =>
  quietLstat(dir)?.isDirectory()
    ? entryNames(dir)
        .filter((name) => !TERMINAL_TRANSIENT_ENTRIES.has(name))
        .reduce((total, name) => total + treeBytes(join(dir, name)), 0)
    : 0;

const recordNumber = (name, prefix) => {
  const middle = name.startsWith(`${prefix}-`) && name.endsWith('.json') ? name.slice(prefix.length + 1, -'.json'.length) : '';
  return /^\d{1,15}$/.test(middle) ? Number(middle) : 0;
};

const highestNumber = (dir, prefix) => readdirOrEmpty(dir).reduce((highest, name) => Math.max(highest, recordNumber(name, prefix)), 0);

/**
 * Creates the next numbered record `<prefix>-<n>.json` in a folder, with an exclusive create.
 *
 * The function lists the folder once and takes the highest number plus 1. Each EEXIST means that
 * another writer created a record, so it tries the next number, with at most 16 attempts in all.
 *
 * @param {string} dir - The folder; the function creates it when it is missing.
 * @param {string} prefix - The record name prefix, such as `start`.
 * @param {unknown} value - The record content.
 * @returns {string} The path of the created record.
 * @throws {Error} When 16 attempts meet existing records.
 */
export const createNumbered = (dir, prefix, value) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const first = highestNumber(dir, prefix) + 1;
  const attempt = (number) => {
    if (number >= first + NUMBERED_ATTEMPTS) throw new Error(`No free ${prefix} record number in ${dir} after ${NUMBERED_ATTEMPTS} attempts.`);
    const path = join(dir, `${prefix}-${number}.json`);
    return createExclusive(path, value) ? path : attempt(number + 1);
  };
  return attempt(first);
};

/**
 * Replaces a terminal record atomically and makes it durable.
 *
 * The function flushes the temporary file before the rename and, on POSIX, flushes the folder after
 * it. After a host crash the record is therefore the old or the new record. A terminal `state.json`
 * takes this path.
 *
 * @param {string} path - The record path.
 * @param {unknown} value - The record content: a string, or a value stored as JSON.
 * @returns {void}
 * @throws {Error} When the write, the rename or the folder flush fails.
 */
export const writeTerminal = (path, value) => {
  writeAtomic(path, value);
  flushFolder(dirname(path));
};

/**
 * Creates a terminal record exclusively and makes it durable.
 *
 * The function links a flushed temporary file to the record name and, on POSIX, flushes the folder.
 * After a host crash the record is therefore absent or whole. `result.json`, `reap.json` and
 * `link.json` take this path.
 *
 * @param {string} path - The record path.
 * @param {unknown} value - The record content: a string, or a value stored as JSON.
 * @returns {boolean} True when this call created the record, false when it existed.
 * @throws {Error} When the write or the folder flush fails.
 */
export const createTerminal = (path, value) => {
  const created = createExclusive(path, value);
  if (created) flushFolder(dirname(path));
  return created;
};

const invalid = (problem) => ({ status: 'invalid', value: null, problem });

const openNoFollow = (path) => {
  // WHY: O_NONBLOCK keeps the open of a FIFO from waiting for a writer, so the fstat check can refuse it.
  if (POSIX) return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  // WHY: Windows offers no O_NOFOLLOW; the lstat check before the open refuses a link there.
  if (lstatSync(path).isSymbolicLink()) throw Object.assign(new Error('link'), { code: 'ELOOP' });
  return openSync(path, 'r');
};

const checkedOnce = (path, { maxBytes, validate, parse = JSON.parse }) => {
  const opened = (() => {
    try {
      return { fd: openNoFollow(path) };
    } catch (error) {
      if (error.code === 'ENOENT') return { read: { status: 'absent', value: null, problem: null } };
      if (error.code === 'ELOOP' || error.code === 'EMLINK') return { read: invalid('link'), final: true };
      if (error.code === 'EISDIR') return { read: invalid('not_regular'), final: true };
      return { read: invalid('open'), final: !TRANSIENT_OPEN_ERRORS.has(error.code) };
    }
  })();
  if (opened.read) return opened;
  try {
    const stats = fstatSync(opened.fd);
    if (!stats.isFile()) return { read: invalid('not_regular'), final: true };
    if (POSIX && stats.uid !== process.getuid()) return { read: invalid('owner'), final: true };
    if (stats.size > maxBytes) return { read: invalid('size'), final: true };
    const parsed = (() => {
      try {
        return { value: parse(readFileSync(opened.fd, 'utf8')) };
      } catch {
        return null;
      }
    })();
    if (!parsed) return { read: invalid('parse'), final: false };
    if (validate && !validate(parsed.value)) return { read: invalid('schema'), final: true };
    return { read: { status: 'valid', value: parsed.value, problem: null } };
  } finally {
    closeSync(opened.fd);
  }
};

/**
 * Reads one record under the reader checks and retries a failed read once after 50 ms.
 *
 * The reader opens the record without following a link, accepts only a regular file within the size
 * bound, checks the owner on POSIX and applies the schema check. A parse failure or a passing open
 * error gets the retry, because a replace can make a read fail for a moment on Windows. A record that
 * still fails reads as invalid, never as empty.
 *
 * @param {string} path - The record path.
 * @param {{maxBytes: number, validate?: (value: unknown) => boolean, parse?: (text: string) => unknown}} limits - The size bound, the optional schema check and the parser of the content, JSON by default; a parser that throws marks the read as a parse failure.
 * @returns {RecordRead} The checked read.
 */
export const readChecked = (path, limits) => {
  const first = checkedOnce(path, limits);
  if (first.read.status !== 'invalid' || first.final) return first.read;
  sleepSync(RETRY_DELAY_MS);
  return checkedOnce(path, limits).read;
};

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const JOB_FILE_CHECKS = {
  request: { name: 'request.json', maxBytes: SMALL_RECORD_BYTES, validate: isRecord },
  state: { name: 'state.json', maxBytes: SMALL_RECORD_BYTES, validate: (value) => isRecord(value) && typeof value.state === 'string' },
  launch: { name: 'launch.json', maxBytes: SMALL_RECORD_BYTES, validate: isRecord },
  result: {
    name: 'result.json',
    maxBytes: RESULT_RECORD_BYTES,
    validate: (value) => isRecord(value) && isRecord(value.outcome) && typeof value.outcome.state === 'string',
  },
  reap: { name: 'reap.json', maxBytes: SMALL_RECORD_BYTES, validate: (value) => isRecord(value) && (value.state === 'failed' || value.state === 'cancelled') },
  cancel: { name: 'cancel.json', maxBytes: SMALL_RECORD_BYTES, validate: isRecord },
  drain: { name: 'drain.json', maxBytes: SMALL_RECORD_BYTES, validate: isRecord },
  reapDrain: { name: 'reap-drain.json', maxBytes: SMALL_RECORD_BYTES, validate: isRecord },
  gateDecision: { name: 'gate-decision.json', maxBytes: SMALL_RECORD_BYTES, validate: isRecord },
};

const readListed = (dir, names, { name, maxBytes, validate }) => {
  if (!names.has(name)) return { value: undefined, unreadable: false };
  const read = readChecked(join(dir, name), { maxBytes, validate });
  if (read.status === 'valid') return { value: read.value, unreadable: false };
  return { value: undefined, unreadable: read.status === 'invalid' };
};

/**
 * Reads every file of a job folder that the job view folds, within the reader bounds.
 *
 * The reader bounds `state.json`, `request.json` and `launch.json` to 256 KiB and `result.json` to
 * 16 MiB; the other records take the 256 KiB bound too. A file that the listing names but that
 * fails after one retry joins the unreadable list; it never reads as missing.
 *
 * @param {string} dir - The job folder.
 * @param {string} id - The job id.
 * @returns {import('./job-control.mjs').JobFiles} The files of the folder.
 */
export const readJobFiles = (dir, id) => {
  const listing = readdirOrEmpty(dir);
  const names = new Set(listing);
  const reads = Object.fromEntries(Object.entries(JOB_FILE_CHECKS).map(([key, check]) => [key, { name: check.name, ...readListed(dir, names, check) }]));
  const attempts = listing
    .map((name) => ({ name, number: Number(name.match(REAP_ATTEMPT_NAME)?.[1] ?? 0) }))
    .filter(({ number }) => number > 0)
    .toSorted((left, right) => left.number - right.number)
    .map(({ name }) => ({ name, ...readListed(dir, names, { name, maxBytes: SMALL_RECORD_BYTES, validate: isRecord }) }));
  const heartbeat = names.has('heartbeat') ? lstatOrNull(join(dir, 'heartbeat')) : null;
  const unreadable = [...Object.values(reads), ...attempts].filter((read) => read.unreadable).map((read) => read.name);
  return {
    id,
    request: reads.request.value,
    state: reads.state.value,
    launch: reads.launch.value,
    result: reads.result.value,
    reap: reads.reap.value,
    cancel: reads.cancel.value,
    drain: reads.drain.value,
    reapDrain: reads.reapDrain.value,
    gateDecision: reads.gateDecision.value,
    reapAttempts: attempts.filter((read) => read.value !== undefined).map((read) => read.value),
    heartbeatMs: heartbeat ? heartbeat.mtimeMs : null,
    createdMs: creationMs(dir, id, reads.request.value),
    unreadable,
    ticket: null,
  };
};

/**
 * Creates the folder of a launch that never got one, with its request and its terminal record.
 *
 * The exclusive mkdir admits one creator among the reader, the reaper and the cancel handler. The
 * launcher that later meets the folder spawns no worker.
 *
 * @param {string} workspaceDir - The workspace folder.
 * @param {string} jobId - The job id of the consumed ticket.
 * @param {import('./job-control.mjs').JobRequest} request - The request that the ticket froze.
 * @param {import('./job-control.mjs').ReapRecord} reap - The terminal record: cancelled or `launch_failed`.
 * @returns {boolean} True when this call created the folder, false when it existed.
 * @throws {Error} When the job id cannot name a folder, or when a write fails for another reason than an existing folder.
 */
export const createReapedJob = (workspaceDir, jobId, request, reap) => {
  if (!isJobId(jobId)) throw new Error(`The job id ${jobId} cannot name a folder.`);
  const jobsDir = join(workspaceDir, 'jobs');
  mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const dir = join(jobsDir, jobId);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  createExclusive(join(dir, 'request.json'), { ...request, jobId });
  createTerminal(join(dir, 'reap.json'), reap);
  return true;
};

const walkTemporaries = (dir) => {
  const entries = (() => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') return [];
      throw error;
    }
  })();
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walkTemporaries(path);
    if (!entry.isFile() || !TEMPORARY_NAME.test(entry.name)) return [];
    const stats = lstatOrNull(path);
    return stats ? [{ path, mtimeMs: stats.mtimeMs }] : [];
  });
};

/**
 * Lists the temporary files of the write disciplines below a folder, without following links.
 *
 * A temporary file has the name `.<name>.<pid>-<8 hex>.tmp`. The walk descends into plain folders
 * only, so a link never leads it outside the folder.
 *
 * @param {string} dir - The folder to walk, usually the state root.
 * @returns {{path: string, mtimeMs: number}[]} Each temporary file with its modification time.
 */
export const listTemporaries = (dir) => walkTemporaries(dir);
