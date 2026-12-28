// SPDX-License-Identifier: Apache-2.0
/** @file Keeps a set of changes with all new contents in one file, and binds everything in it to one digest. */

import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { canonicalJson, textDigest } from './canonical.mjs';
import { READ_ONLY, changed, chunksOf } from './read-whole.mjs';
import { refuse, stop } from './refusal.mjs';

const VERSION = 1;
const CHUNK_BYTES = 1024 * 1024;
const MOST_HEAD_BYTES = 64 * 1024 * 1024;
const LINE_END = 0x0a;

/**
 * The first line of the file. The contents follow in the order of `contents`, without anything between them.
 *
 * @typedef {object} Head
 * @property {number} version - The form of the file.
 * @property {string} base - The digest of the view on which the run worked.
 * @property {import('./changeset.mjs').Change[]} changes - The changes.
 * @property {import('./changeset.mjs').Problem[]} problems - What keeps them out of the project.
 * @property {{sha256: string, bytes: number}[]} contents - The new contents, each once.
 */

const contentsOf = (changes) => Array.from(new Map(changes.flatMap(({ after }) => (after === null ? [] : [[after.sha256, { sha256: after.sha256, bytes: after.bytes }]]))).values());

const headFor = ({ base, changes, problems }) => canonicalJson({ version: VERSION, base, changes, problems, contents: contentsOf(changes) });

/**
 * Tells how large the file of a set of changes gets.
 *
 * @param {{base: string, changes: import('./changeset.mjs').Change[], problems: import('./changeset.mjs').Problem[]}} set - The set.
 * @returns {number} The bytes.
 */
export const roomFor = (set) => contentsOf(set.changes).reduce((sum, { bytes }) => sum + bytes, Buffer.byteLength(headFor(set)) + 1);

/**
 * Writes a set of changes.
 *
 * @param {string} place - An empty file that only the component can write.
 * @param {Parameters<typeof roomFor>[0]} set - The set.
 * @param {(path: string) => string} placeOf - Tells where the new content of a changed path lies.
 * @param {{breathe: () => Promise<void>, flush?: boolean}} call - What lets other work go first, and whether the file must outlast a loss of power.
 * @returns {Promise<string>} The digest of the set. It names the changes, the problems and every content.
 * @throws {Error} With the code `ECHANGED` when a content is no longer the one that the set names; otherwise as the system refuses it.
 */
export const writeChangeset = async (place, set, placeOf, { breathe, flush = false }) => {
  const { changes } = set;
  const head = headFor(set);
  const fd = openSync(place, 'r+');
  try {
    writeFileSync(fd, `${head}\n`);
    for (const { sha256 } of contentsOf(changes)) {
      const source = placeOf(changes.find(({ after }) => after?.sha256 === sha256).path);
      const hash = createHash('sha256');
      for (const chunk of chunksOf(source, lstatSync(source, { bigint: true }))) {
        hash.update(chunk);
        writeFileSync(fd, chunk);
        await breathe();
      }
      if (hash.digest('hex') !== sha256) throw changed();
    }
    if (flush) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return textDigest(head);
};

const readAt = (fd, bytes, position) => {
  const chunk = Buffer.allocUnsafe(bytes);
  return chunk.subarray(0, readSync(fd, chunk, 0, bytes, position));
};

const headOf = (fd) => {
  const parts = [];
  for (let position = 0; position < MOST_HEAD_BYTES; position += CHUNK_BYTES) {
    const part = readAt(fd, CHUNK_BYTES, position);
    const end = part.indexOf(LINE_END);
    parts.push(end === -1 ? part : part.subarray(0, end));
    if (end !== -1) return Buffer.concat(parts).toString('utf8');
    if (part.length < CHUNK_BYTES) return null;
  }
  return null;
};

// WHY: a file that was only read loses nothing when it cannot be closed, and the error must not take the place of the answer about what was done with the set.
const closeAfterReading = (fd) => {
  try {
    closeSync(fd);
  } catch {
    return;
  }
};

const ALTERED = Object.freeze(['changeset_altered', 'The set of changes is not the one that was sealed.']);

/**
 * Opens a set of changes that somebody approved.
 *
 * @template T
 * @param {string} place - The file.
 * @param {string} digest - The digest that was approved.
 * @param {(set: Head & {partsOf: (sha256: string) => Generator<Buffer>}) => Promise<T>} use - Works with the set while the file is open. `partsOf` hands out a content in parts and throws a `Refused` at its end when it is not the named one.
 * @returns {Promise<T | import('./refusal.mjs').Refusal>} What `use` gives, or a refusal when the file is not the approved one.
 */
export const withChangeset = async (place, digest, use) => {
  const fd = openSync(place, READ_ONLY);
  try {
    const text = headOf(fd);
    if (text === null || textDigest(text) !== digest) return refuse(...ALTERED);
    const head = JSON.parse(text);
    if (head.version !== VERSION) return refuse(...ALTERED);
    const starts = new Map();
    head.contents.reduce((start, { sha256, bytes }) => {
      starts.set(sha256, { start, bytes });
      return start + bytes;
    }, Buffer.byteLength(text) + 1);

    const partsOf = function* (sha256) {
      const { start, bytes } = starts.get(sha256);
      const hash = createHash('sha256');
      for (let done = 0; done < bytes;) {
        const part = readAt(fd, Math.min(CHUNK_BYTES, bytes - done), start + done);
        if (part.length === 0) stop(...ALTERED);
        hash.update(part);
        done += part.length;
        yield part;
      }
      if (hash.digest('hex') !== sha256) stop(...ALTERED);
    };
    return await use({ ...head, partsOf });
  } finally {
    closeAfterReading(fd);
  }
};
