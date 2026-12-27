// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Creates and reads the single record files of the state folder, so that a record exists whole or not at all. */

import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';

/** The schema version of the lists that are read from the settings of the user. */
export const SCHEMA_VERSION = 1;

const POSIX = process.platform !== 'win32';
const RETRY_DELAY_MS = 50;
const TRANSIENT_OPEN_ERRORS = new Set(['EACCES', 'EPERM', 'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE']);

/**
 * The checked read of one record, which tells a missing record apart from an unreadable one.
 *
 * @typedef {object} RecordRead
 * @property {'absent' | 'invalid' | 'valid'} status - Absent when no file has the name; invalid when a check or the parse failed after one retry; valid otherwise.
 * @property {any} value - The parsed record when valid, else null.
 * @property {string | null} problem - The fixed label of the failed check: `link`, `not_regular`, `owner`, `size`, `open`, `parse` or `schema`; null otherwise. A disk that does not open or read the file gives `open`, which says nothing about the content.
 */

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const temporaryPath = (path) => join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);

const serialize = (value) => (typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);

const writeFlushed = (path, value) => {
  const fd = openSync(path, 'wx', 0o600);
  try {
    // WHY: an unusual umask could take the right to read from the owner, and the record would never open again.
    if (POSIX) fchmodSync(fd, 0o600);
    // WHY: a single write can take only a part of the text without an error, for example on a disk that is filling up; this call goes on until all is written.
    writeFileSync(fd, serialize(value));
    fsyncSync(fd);
  } catch (error) {
    unlinkQuietly(path);
    throw error;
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

/**
 * Makes the names in a folder durable, because a rename or a link lasts only once its folder entry reaches the disk.
 *
 * Windows offers no flush of a folder, so nothing happens there.
 *
 * @param {string} dir - The folder.
 * @returns {void}
 * @throws {Error} When the folder cannot be opened or flushed.
 */
export const flushFolder = (dir) => {
  if (!POSIX) return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
  try {
    return createLinked(path, value);
  } catch (error) {
    if (!error.isLinkFailure) throw error;
    return createPlain(path, value);
  }
};

const linkedNew = (temporary, path) => {
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw Object.assign(error, { isLinkFailure: true });
  }
};

/**
 * Creates a record that exists with its whole content or not at all, also after a crash or on a full disk.
 *
 * @param {string} path - The record path.
 * @param {unknown} value - The record content: a string, or a value stored as JSON.
 * @returns {boolean} True when this call created the record, false when it existed.
 * @throws {Error} When the content cannot be written, or when the file system offers no hard links.
 */
export const createLinked = (path, value) => {
  const temporary = temporaryPath(path);
  try {
    writeFlushed(temporary, value);
    return linkedNew(temporary, path);
  } finally {
    removeTemporary(temporary);
  }
};

const removeTemporary = (path) => {
  try {
    unlinkSync(path);
  } catch {
    // WHY: the record is there or not, whatever happens to its temporary name; a leftover does no harm, because its name begins with a dot and no reader takes it.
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

const invalid = (problem) => ({ status: 'invalid', value: null, problem });

const openNoFollow = (path) => {
  // WHY: O_NONBLOCK keeps the open of a FIFO from waiting for a writer, so the fstat check can refuse it.
  if (POSIX) return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  // WHY: Windows offers no O_NOFOLLOW; the lstat check before the open refuses a link there.
  if (lstatSync(path).isSymbolicLink()) throw Object.assign(new Error('link'), { code: 'ELOOP' });
  return openSync(path, 'r');
};

const textOrNull = (fd) => {
  try {
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  }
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
    const text = textOrNull(opened.fd);
    if (text === null) return { read: invalid('open'), final: false };
    const parsed = (() => {
      try {
        return { value: parse(text) };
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
