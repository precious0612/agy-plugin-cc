// SPDX-License-Identifier: Apache-2.0
/** @file Reads one file completely, makes sure that it is still the one that was examined before, and tells a change apart from a failure. */

import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync } from 'node:fs';

const CHUNK_BYTES = 1024 * 1024;

/** How a place is opened for reading: no link is followed, and a pipe that took the place of a file is not waited for. */
export const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Builds the error for something that changed while it was read.
 *
 * @returns {Error & {code: 'ECHANGED'}} The error.
 */
export const changed = () => Object.assign(new Error('It changed while it was read.'), { code: 'ECHANGED' });

/**
 * Sums up what the system says about a file, so that two looks can be compared.
 *
 * @param {import('node:fs').BigIntStats} stats - What the system said, without following a link.
 * @returns {string} A text that changes with every change of the file that shows in its times, its size or its identity.
 */
export const stampOf = ({ dev, ino, size, mtimeNs, ctimeNs }) => [dev, ino, size, mtimeNs, ctimeNs].join(':');

/**
 * Tells whether an error means that a place is no longer what it was when it was examined.
 *
 * @param {{code?: string}} error - The error.
 * @returns {boolean} True when the place vanished, became something else or changed.
 */
export const isChange = ({ code }) => ['ECHANGED', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(code);

/**
 * Tells whether an error means that the system does not let the component read a place.
 *
 * @param {{code?: string}} error - The error.
 * @returns {boolean} True for a missing permission and for a path that is longer than the system takes.
 */
export const isDenied = ({ code }) => ['EACCES', 'EPERM', 'ENAMETOOLONG'].includes(code);

/**
 * Hands out every byte of a file, in order. The file is closed when the last part was taken or the reader stops.
 *
 * @param {string | Buffer} path - The path.
 * @param {import('node:fs').BigIntStats} stats - What the system said about it before, without following a link.
 * @param {{flush?: boolean}} [options] - Whether the file is made durable as well.
 * @returns {Generator<Buffer>} The parts; each is only valid until the next one is taken.
 * @throws {Error} With the code `ECHANGED` when another file lies there or the size changed; otherwise as the system refuses it.
 */
export const chunksOf = function* (path, stats, { flush = false } = {}) {
  const fd = openSync(path, READ_ONLY);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.ino !== stats.ino || opened.dev !== stats.dev) throw changed();
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let total = 0n;
    for (let read = readSync(fd, chunk); read > 0 && total <= stats.size; read = readSync(fd, chunk)) {
      yield chunk.subarray(0, read);
      total += BigInt(read);
    }
    if (total !== stats.size) throw changed();
    if (flush) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};
