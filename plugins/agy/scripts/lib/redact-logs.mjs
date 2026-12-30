// SPDX-License-Identifier: Apache-2.0
/** @file Writes the bounded, masked copies of the raw agy logs of a job and removes the raw logs. */

import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { openKeyBlock, redact } from './redact.mjs';
import { createExclusive, exists } from './state.mjs';

/** Whether the worker and the reaper write the masked log copies; the owning package sets it once the copies are implemented. */
export const ACTIVE = true;

/**
 * The options of one masking pass over a job folder.
 *
 * @typedef {object} LogCopyOptions
 * @property {'' | 'reap-'} prefix - The name prefix of the copies: none for the worker, `reap-` for the reaper of a dead worker.
 * @property {string | null} homePrefix - The home-folder prefix that the mask shows as `~`.
 */

/**
 * What one masking pass wrote and removed.
 *
 * @typedef {object} LogCopies
 * @property {string[]} written - The masked copies that the pass created, prefixed with `reap-` for a dead worker.
 * @property {string[]} removed - The raw logs that the pass removed.
 */

/** Each raw agy log of a job folder and the name of its masked copy. */
const LOGS = Object.freeze([
  ['agy.log', 'agy-log.txt'],
  ['probe.log', 'probe-log.txt'],
  ['probe-denied.log', 'probe-denied-log.txt'],
]);
// WHY: the head holds the startup and settings lines and the tail holds the end of the run; diagnosis needs both and no more.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 64 * 1024;
const SCAN_BYTES = 64 * 1024;
const LINE_FEED = 0x0a;
// WHY: a key BEGIN or END line holds only these characters, so a split after any other character never cuts one.
const MARKER_CHARACTER = /[-A-Z0-9 ]/;
// WHY: no real key label comes near this length, so a longer run of marker characters is split where it stands.
const MARKER_RUN_LIMIT = 4 * 1024;

const readAt = (fd, position, length) => {
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read);
};

/**
 * Reads the complete lines that end within the first HEAD_BYTES of a raw log.
 *
 * @param {number} fd - The open raw log.
 * @returns {Buffer} The lines, empty when the first line is longer than the head.
 */
const headOf = (fd) => {
  const window = readAt(fd, 0, HEAD_BYTES);
  return window.subarray(0, window.lastIndexOf(LINE_FEED) + 1);
};

/**
 * Reads the lines that start within the last TAIL_BYTES of a raw log.
 *
 * @param {number} fd - The open raw log.
 * @param {number} size - The size of the raw log, above HEAD_BYTES plus TAIL_BYTES.
 * @returns {{start: number, bytes: Buffer}} The offset of the first kept line and the kept lines, empty when the last line is longer than the tail.
 */
const tailOf = (fd, size) => {
  const from = size - TAIL_BYTES - 1;
  const window = readAt(fd, from, TAIL_BYTES + 1);
  const lineFeed = window.indexOf(LINE_FEED);
  const start = lineFeed < 0 ? size : from + lineFeed + 1;
  return { start, bytes: window.subarray(start - from) };
};

/**
 * Finds where a part can end without cutting a key BEGIN or END line: after its last character that no such line holds.
 *
 * A trailing run of marker characters longer than MARKER_RUN_LIMIT ends the part where it
 * stands, so the scan memory stays bounded.
 *
 * @param {string} text - The part.
 * @returns {number} The end of the part to scan now; the rest joins the next part.
 */
const splitPoint = (text) => {
  let at = text.length;
  while (at > 0 && MARKER_CHARACTER.test(text[at - 1])) at -= 1;
  return text.length - at > MARKER_RUN_LIMIT ? text.length : at;
};

/**
 * Names the private key block that is open at an offset of a raw log, as the mask of the whole log reads it.
 *
 * A key block that the tail starts in can begin anywhere before the tail, and a block without
 * an END line runs to the end of the log, so the scan reads the raw log from its start.
 *
 * Complexity: O(n) time in the offset; the memory holds one part plus one run of marker characters.
 *
 * @param {number} fd - The open raw log.
 * @param {number} end - The offset, a line start.
 * @returns {string | null} The label of the open block, or null.
 */
const openKeyBlockAt = (fd, end) => {
  let label = null;
  let carry = '';
  for (let position = 0; position < end; position += SCAN_BYTES) {
    // WHY: latin1 maps each byte to one character, so a part never splits a character, and the ASCII markers read the same.
    const text = carry + readAt(fd, position, Math.min(SCAN_BYTES, end - position)).toString('latin1');
    const cut = splitPoint(text);
    label = openKeyBlock(text.slice(0, cut), label);
    carry = text.slice(cut);
  }
  return openKeyBlock(carry, label);
};

/**
 * Masks the kept tail as the mask of the whole log masks it.
 *
 * A key block that is open where the tail starts gets its BEGIN line in front of the tail, so
 * the private-key row masks the rest of the block up to its END line, or to the end of the log.
 *
 * @param {number} fd - The open raw log.
 * @param {{start: number, bytes: Buffer}} tail - The kept tail.
 * @param {string | null} homePrefix - The home-folder prefix that the mask shows as `~`.
 * @returns {string} The masked tail.
 */
const maskedTail = (fd, tail, homePrefix) => {
  if (tail.bytes.length === 0) return '';
  const text = tail.bytes.toString('utf8');
  const label = openKeyBlockAt(fd, tail.start);
  return redact(label === null ? text : `-----BEGIN ${label}-----\n${text}`, homePrefix).text;
};

const endingWithLineFeed = (text) => (text === '' || text.endsWith('\n') ? text : `${text}\n`);

/**
 * Reads the bounded head and tail of a raw log without following a link and masks them.
 *
 * The mask recognizes a token or an address only at its full length, so a cut through a line
 * would leave the head or the rest of a value unmasked. A log above HEAD_BYTES plus TAIL_BYTES
 * therefore keeps only the complete lines of its first and its last 64 KiB. The head and the
 * tail are masked as separate texts, so a key block that is open at the head end ends there and
 * cannot take the note and the tail.
 *
 * @param {string} path - The raw log.
 * @param {string | null} homePrefix - The home-folder prefix that the mask shows as `~`.
 * @param {number} [extraOpenFlags] - Additional flags for opening the raw log.
 * @returns {string | null} The masked text with a note on the raw bytes between head and tail, or null when no regular file exists.
 */
const maskedCopyOf = (path, homePrefix, extraOpenFlags = 0) => {
  let fd;
  try {
    // SAFETY: O_NOFOLLOW refuses a link in place of the raw log, so the copy never holds another file; Windows lacks the flag.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | extraOpenFlags);
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'EMLINK'].includes(error.code)) return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const size = stat.size;
    if (size <= HEAD_BYTES + TAIL_BYTES) return redact(readAt(fd, 0, size).toString('utf8'), homePrefix).text;
    const head = headOf(fd);
    const tail = tailOf(fd, size);
    const note = `[${size - head.length - tail.bytes.length} bytes of the raw log are not kept]\n`;
    return `${endingWithLineFeed(redact(head.toString('utf8'), homePrefix).text)}${note}${maskedTail(fd, tail, homePrefix)}`;
  } finally {
    closeSync(fd);
  }
};

// WHY: the startup, settings and hook lines that the log facts read sit at the start of a run log.
const RUN_LOG_READ_BYTES = 256 * 1024;

/**
 * Reads the start of the run log of a job folder: the masked copy once it exists, else the raw log.
 *
 * The log facts and the startup facts read this text after the drain, on either side of the masking pass.
 *
 * @param {string} dir - The job folder.
 * @returns {string | null} At most the first 256 KiB of the log, or null when the job folder holds neither log.
 * @throws {Error} When a present log cannot be read.
 */
export const readRunLog = (dir) => {
  const path = ['agy-log.txt', 'agy.log'].map((name) => join(dir, name)).find((candidate) => exists(candidate));
  if (!path) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return readAt(fd, 0, Math.min(RUN_LOG_READ_BYTES, fstatSync(fd).size)).toString('utf8');
  } finally {
    closeSync(fd);
  }
};

/**
 * Saves the bounded, masked selective probe log before another probe can use its raw path.
 *
 * @param {string} dir - The job folder.
 * @param {string | null} homePrefix - The home-folder prefix to mask.
 * @returns {void}
 * @throws {Error} When a present raw log cannot be read or the masked record cannot be created.
 */
export const maskSelectiveProbeLog = (dir, homePrefix) => {
  const raw = join(dir, 'probe-denied.log');
  const name = 'probe-selective-log.txt';
  // WHY: a FIFO must fail the regular-file check without waiting for a writer.
  const text = maskedCopyOf(raw, homePrefix, constants.O_NONBLOCK ?? 0);
  if (text === null) {
    if (exists(raw)) throw new Error('The selective probe log is not a readable regular file.');
    return;
  }
  if (!createExclusive(join(dir, name), text)) throw new Error(`The ${name} record already exists.`);
  unlinkSync(raw);
};

/**
 * Writes the masked copies of the raw agy logs of one job folder and then removes the raw logs.
 *
 * Each copy keeps a bounded head and tail of its raw log, masked with the redaction table,
 * because a raw agy log can hold the account address. The head and the tail hold whole lines
 * only, and a key block that is open where the tail starts stays masked, so no cut leaves part
 * of a masked value readable. The worker writes the masked copies after the drain.
 * The reaper of a dead worker prefixes each copy with `reap-`. Every copy comes from an
 * exclusive create, so a second pass keeps the first copy.
 * A raw log leaves only once its masked copy exists. A missing raw log yields no copy.
 *
 * @param {string} dir - The job folder.
 * @param {LogCopyOptions} options - The name prefix of the copies and the home-folder prefix to mask.
 * @returns {LogCopies} The copies written and the raw logs removed.
 * @throws {Error} When a present raw log or a copy cannot be read or written.
 */
export const maskLogCopies = (dir, { prefix, homePrefix }) =>
  LOGS.reduce(
    (done, [raw, copy]) => {
      const text = maskedCopyOf(join(dir, raw), homePrefix);
      if (text === null) return done;
      const name = `${prefix}${copy}`;
      const created = createExclusive(join(dir, name), text);
      if (!created && !exists(join(dir, name))) return done;
      unlinkSync(join(dir, raw));
      return { written: created ? [...done.written, name] : done.written, removed: [...done.removed, raw] };
    },
    { written: [], removed: [] },
  );
