// SPDX-License-Identifier: Apache-2.0
/** @file Measures a file or a folder with everything below it, and computes one digest over its content. It follows no link and changes nothing. */

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync, readdirSync, readlinkSync } from 'node:fs';
import { canonicalJson } from './canonical.mjs';

/** The most files, folders and links that are measured. */
export const MOST_ENTRIES = 100_000;

/** How many folders may lie inside each other. The way to an entry is followed from the start each time, so depth multiplies the time. */
export const MOST_DEPTH = 100;

const CHUNK_BYTES = 1024 * 1024;
const BLOCK_BYTES = 512n;
const USUAL_UNIT = 4096n;
const FILE_TYPE = 0o170000n;
const SLASH = Buffer.from('/');
// WHY: O_NONBLOCK keeps the open of a pipe that took the place of a file from waiting for a writer.
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const changed = () => Object.assign(new Error('It changed while it was measured.'), { code: 'ECHANGED' });
const tooMany = () => Object.assign(new Error('It holds too many entries.'), { code: 'ETOOMANY' });
const tooDeep = () => Object.assign(new Error('Too many folders lie inside each other.'), { code: 'ETOODEEP' });

const typeOf = (stats) => {
  if (stats.isDirectory()) return 'folder';
  if (stats.isFile()) return 'file';
  return stats.isSymbolicLink() ? 'link' : 'other';
};

// PERF: the names come one by one, so a folder with millions of entries is left at the limit and never held in memory.
const inAnyOrder = function* (path) {
  const folder = opendirSync(path, { encoding: 'buffer' });
  try {
    for (let entry = folder.readSync(); entry !== null; entry = folder.readSync()) yield entry.name;
  } finally {
    folder.closeSync();
  }
};

const inOrder = (path) => readdirSync(path, { encoding: 'buffer' }).sort((one, two) => Buffer.compare(one, two));

// WHY: on Linux a name can hold bytes that are no text, so names stay bytes here and are written one character for each byte.
const itemsAt = function* (path, name, namesIn, depth = 0) {
  const stats = lstatSync(path, { bigint: true });
  const type = typeOf(stats);
  yield { path, name, type, stats };
  if (type !== 'folder') return;
  if (depth === MOST_DEPTH) throw tooDeep();
  for (const child of namesIn(path)) yield* itemsAt(Buffer.concat([path, SLASH, child]), `${name}/${child.toString('latin1')}`, namesIn, depth + 1);
};

const logicalSize = ({ type, stats }) => (type === 'folder' ? 0n : stats.size);

/**
 * Finds out how much of the space an entry takes.
 *
 * Usually that is its logical size. When the disk holds more for it than the content explains, as for
 * the second data stream that a file can have on macOS, that larger size counts. A folder takes
 * nothing as long as its names fit into one unit of the disk.
 */
const takenBy = (item) => {
  const { blocks, blksize } = item.stats;
  const unit = blksize || USUAL_UNIT;
  const content = logicalSize(item);
  const explained = item.type === 'folder' ? unit : ((content + unit - 1n) / unit) * unit;
  const allocated = blocks * BLOCK_BYTES;
  return allocated > explained ? allocated : content;
};

/**
 * The size of a place.
 *
 * @typedef {object} Measure
 * @property {'file' | 'folder' | 'link' | 'other'} type - What lies there.
 * @property {{dev: string, ino: string}} identity - The identity of the place itself.
 * @property {number} bytes - The logical size of all files and links.
 * @property {number} entries - The number of files, folders and links, the place itself included.
 * @property {number} taken - The bytes that count against a limit; more than `bytes` when the disk holds data that is no content of a file. Large extended attributes stay invisible on macOS.
 */

const identityOf = ({ dev, ino }) => ({ dev: String(dev), ino: String(ino) });

const measured = (path, namesIn, most, visit) => {
  let [root, bytes, taken, entries] = [null, 0n, 0n, 0];
  for (const item of itemsAt(Buffer.from(path), '', namesIn)) {
    root ??= item;
    entries += 1;
    if (entries > most) throw tooMany();
    bytes += logicalSize(item);
    taken += takenBy(item);
    visit(item);
  }
  return { type: root.type, identity: identityOf(root.stats), bytes: Number(bytes), entries, taken: Number(taken) };
};

/**
 * Measures a place without reading any content.
 *
 * @param {string} path - The path.
 * @param {number} [most] - The most entries that are looked at.
 * @returns {Measure} The size; a link counts as itself, whatever it leads to.
 * @throws {Error} When a part cannot be looked at, or when there are more entries.
 */
export const sizeOf = (path, most = MOST_ENTRIES) => measured(path, inAnyOrder, most, () => {});

const digestOfFile = ({ path, stats }, flush) => {
  const fd = openSync(path, READ_ONLY);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) throw changed();
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let total = 0n;
    for (let read = readSync(fd, chunk); read > 0 && total <= stats.size; read = readSync(fd, chunk)) {
      hash.update(chunk.subarray(0, read));
      total += BigInt(read);
    }
    if (total !== stats.size) throw changed();
    if (flush) fsyncSync(fd);
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
};

const flushFolderAt = ({ path }) => {
  const fd = openSync(path, READ_ONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const CONTENT = {
  folder: (item, flush) => {
    if (flush) flushFolderAt(item);
    return null;
  },
  file: digestOfFile,
  link: ({ path }) => readlinkSync(path, { encoding: 'buffer' }).toString('latin1'),
  other: ({ stats }) => String(stats.mode & FILE_TYPE),
};

/**
 * Measures a place and computes a digest over the names, types and contents of all its entries.
 *
 * It reads every byte, so its caller first makes sure that the size is within a limit. Times, modes,
 * extended attributes and the second data stream of macOS are no part of the digest.
 *
 * @param {string} path - The path.
 * @param {{most?: number, flush?: boolean}} [options] - The most entries that are looked at, and whether everything is made durable on the way.
 * @returns {Measure & {digest: string}} The size and the digest.
 * @throws {Error} When a part cannot be read or made durable, when a file changed meanwhile, or when there are more entries.
 */
export const fingerprintOf = (path, { most = MOST_ENTRIES, flush = false } = {}) => {
  const hash = createHash('sha256');
  const size = measured(path, inOrder, most, (item) => hash.update(`${canonicalJson([item.name, item.type, String(logicalSize(item)), CONTENT[item.type](item, flush)])}\n`));
  return { ...size, digest: hash.digest('hex') };
};
