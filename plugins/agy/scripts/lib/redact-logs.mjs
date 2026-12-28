// SPDX-License-Identifier: Apache-2.0
/** @file Turns the raw log of a run into a bounded, masked text that repeats nothing of the task. */

import { closeSync, fstatSync, openSync, readSync, unlinkSync } from 'node:fs';
import { READ_ONLY } from './read-whole.mjs';
import { openKeyBlock, redact } from './redact.mjs';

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
  return redact(label === null ? text : `-----BEGIN ${label}-----\n${text}`, homePrefix);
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
    if (size <= HEAD_BYTES + TAIL_BYTES) return redact(readAt(fd, 0, size).toString('utf8'), homePrefix);
    const head = headOf(fd);
    if (size > MOST_SCANNED) return `${redact(head.toString('utf8'), homePrefix)}[${size - head.length} bytes of the raw log are not kept]\n`;
    const tail = tailOf(fd, size);
    const note = `[${size - head.length - tail.bytes.length} bytes of the raw log are not kept]\n`;
    return `${endingWithLineFeed(redact(head.toString('utf8'), homePrefix))}${note}${maskedTail(fd, tail, homePrefix)}`;
  } finally {
    closeSync(fd);
  }
};

/**
 * Reads the raw log of a run once, masked, and removes it.
 *
 * The text holds a bounded head and tail of the log, masked with the redaction table, because a raw
 * log can hold the account address. The head and the tail hold whole lines only, and a key block that
 * is open where the tail starts stays masked, so no cut leaves part of a masked value readable.
 *
 * @param {string} raw - The raw log, which lies where agy can write.
 * @param {string | null} homePrefix - The home folder that the mask shows as `~`.
 * @returns {string | null} The masked text, or null without a log.
 * @throws {Error} When the log cannot be read or removed.
 */
export const takeLog = (raw, homePrefix) => {
  const text = maskedCopyOf(raw, homePrefix);
  if (text !== null) unlinkSync(raw);
  return text;
};

// WHY: a program can shorten or quote what it repeats, so a line counts as repeated by its beginning, in each of its spellings.
const PIECE = 40;
const SHORTEST_PIECE = 8;
const MOST_PIECES = 1000;

// A program in Go spells these signs as numbers when it quotes a text.
const SIGNS_IN_GO = Object.freeze({ '<': String.raw`\u003c`, '>': String.raw`\u003e`, '&': String.raw`\u0026` });

// As it is, as it reads inside of quotes, and as a program in Go quotes it.
const spellingsOf = (piece) => {
  const quoted = JSON.stringify(piece).slice(1, -1);
  return [piece, quoted, quoted.replaceAll(/[<>&]/g, (sign) => SIGNS_IN_GO[sign])];
};

const linesOf = (text) => text.split('\n').map((line) => line.trim()).filter((line) => line !== '');

/**
 * Finds by what a text is recognised in a log.
 *
 * A short line, such as a bracket or a number, stands in many lines that repeat nothing. So a text
 * without a longer line counts only where it stands alone or in quotes.
 *
 * @returns {{pieces: string[], alone: string[]}} What a line contains that repeats the text, and what it is as a whole.
 */
const tracesOf = (text, homePrefix) => {
  // WHY: a secret of the text can stand masked in the log, or as it is where the mask does not know its spelling.
  const telling = [text, redact(text, homePrefix)].flatMap((one) => linesOf(one)).filter((line) => line.length >= SHORTEST_PIECE);
  if (telling.length === 0) return { pieces: spellingsOf(text.trim()).map((one) => `"${one}"`), alone: linesOf(text) };
  const longest = telling.toSorted((one, other) => other.length - one.length).slice(0, MOST_PIECES);
  return { pieces: longest.flatMap((line) => spellingsOf(line.slice(0, PIECE))), alone: [] };
};

/**
 * Leaves the lines out of a log that repeat a text of the task.
 *
 * Of a very long text only the longest lines are looked for, which is enough to keep it from
 * standing there whole.
 *
 * @param {string} log - The masked log.
 * @param {readonly (string | null | undefined)[]} texts - What agy was given and what it answered.
 * @param {string | null} homePrefix - The home folder, as `takeLog` took it.
 * @returns {string} The other lines, with a note on how many are missing.
 */
export const withoutTexts = (log, texts, homePrefix) => {
  const traces = texts.filter((text) => (text ?? '').trim() !== '').map((text) => tracesOf(text, homePrefix));
  const repeated = Array.from(new Set(traces.flatMap(({ pieces }) => pieces))).filter((piece) => log.includes(piece));
  const alone = new Set(traces.flatMap((one) => one.alone));
  const lines = log.split('\n');
  const kept = lines.filter((line) => !alone.has(line.trim()) && !repeated.some((piece) => line.includes(piece)));
  const missing = lines.length - kept.length;
  return missing === 0 ? log : `${endingWithLineFeed(kept.join('\n'))}[${missing} lines that repeat the task or the answer are not kept]\n`;
};
