// SPDX-License-Identifier: Apache-2.0
/** @file Replaces the raw log of a run by a bounded, masked copy. */

import { closeSync, fstatSync, openSync, readSync, unlinkSync } from 'node:fs';
import { READ_ONLY } from './read-whole.mjs';
import { openKeyBlock, redact } from './redact.mjs';
import { createExclusive } from './state.mjs';

// WHY: the head holds the startup and settings lines and the tail holds the end of the run; diagnosis needs both and no more.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 64 * 1024;
const SCAN_BYTES = 64 * 1024;
// WHY: the mask of the tail needs a look at the whole log before it, and agy can give its log any size without using the disk.
const MOST_SCANNED = 32 * 1024 * 1024;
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
 * therefore keeps only the complete lines of its first and its last 64 KiB, and one above
 * MOST_SCANNED only those of its first. The head and the
 * tail are masked as separate texts, so a key block that is open at the head end ends there and
 * cannot take the note and the tail.
 *
 * @param {string} path - The raw log.
 * @param {string | null} homePrefix - The home-folder prefix that the mask shows as `~`.
 * @returns {string | null} The masked text with a note on the raw bytes between head and tail, or null when no regular file with this one name exists.
 */
const maskedCopyOf = (path, homePrefix) => {
  let fd;
  try {
    // SAFETY: agy can put anything in this place. No link is followed, so the copy never holds another file, and a pipe is not waited for.
    fd = openSync(path, READ_ONLY);
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'EMLINK'].includes(error.code)) return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    const size = stat.size;
    if (size <= HEAD_BYTES + TAIL_BYTES) return redact(readAt(fd, 0, size).toString('utf8'), homePrefix).text;
    const head = headOf(fd);
    if (size > MOST_SCANNED) return `${redact(head.toString('utf8'), homePrefix).text}[${size - head.length} bytes of the raw log are not kept]\n`;
    const tail = tailOf(fd, size);
    const note = `[${size - head.length - tail.bytes.length} bytes of the raw log are not kept]\n`;
    return `${endingWithLineFeed(redact(head.toString('utf8'), homePrefix).text)}${note}${maskedTail(fd, tail, homePrefix)}`;
  } finally {
    closeSync(fd);
  }
};

/**
 * Replaces the raw log of a run by its masked copy.
 *
 * The copy keeps a bounded head and tail of the log, masked with the redaction table, because a raw
 * log can hold the account address. The head and the tail hold whole lines only, and a key block that
 * is open where the tail starts stays masked, so no cut leaves part of a masked value readable. The
 * raw log leaves only once the copy exists.
 *
 * @param {string} raw - The raw log, which lies where agy can write.
 * @param {string} copy - The place of the copy, where agy cannot write.
 * @param {string | null} homePrefix - The home folder that the mask shows as `~`.
 * @returns {string | null} The text of the copy, or null without a log.
 * @throws {Error} When the log cannot be read or the copy cannot be written.
 */
export const maskLog = (raw, copy, homePrefix) => {
  const text = maskedCopyOf(raw, homePrefix);
  if (text === null) return null;
  createExclusive(copy, text);
  unlinkSync(raw);
  return text;
};
