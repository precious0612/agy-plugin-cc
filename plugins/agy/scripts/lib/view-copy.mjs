// SPDX-License-Identifier: Apache-2.0
/** @file Holds the private copy of a view, so that its folder contains exactly the files that were taken into it. */

import { createHash } from 'node:crypto';
import { closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inOrder } from './canonical.mjs';
import { onDisk, removeEmpty } from './private-folder.mjs';
import { isOfFinder } from './protected-rule.mjs';
import { chunksOf } from './read-whole.mjs';

/** An error of the copy, so that nobody takes it for one of the project. Its cause is the error of the system. */
export class CopyError extends Error {
  /**
   * Creates the error.
   *
   * @param {Error} cause - The error of the system.
   */
  constructor(cause) {
    super('The copy cannot be written.', { cause });
  }
}

const inCopy = (act) => {
  try {
    return act();
  } catch (error) {
    throw new CopyError(error);
  }
};

/**
 * A copy that is filled file by file.
 *
 * @typedef {object} Copy
 * @property {(path: string) => {write: (chunk: Buffer) => void, finish: (executable: boolean) => void, close: () => void}} begin - Creates a file. `finish` sets who may use it, and `close` must follow in any case.
 * @property {(path: string) => void} discard - Removes a file, if it was begun, and the folders that are empty then.
 * @property {() => void} clear - Removes everything that was begun, as far as the disk allows it.
 */

/** A copy that keeps nothing, for a view that is only read. */
export const NO_COPY = Object.freeze({ begin: () => ({ write: () => {}, finish: () => {}, close: () => {} }), discard: () => {}, clear: () => {} });

const statsAt = (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

const holds = (path, stats, sha256) => {
  const hash = createHash('sha256');
  for (const part of chunksOf(path, stats)) hash.update(part);
  return hash.digest('hex') === sha256;
};

/**
 * Names what is not as it was copied into a folder any more: a file with another content or another right to be executed, one that is missing, and whatever was added, an empty folder included. The file of Finder does not count, and no link is followed.
 *
 * @param {string} target - The folder of the copy.
 * @param {readonly {path: string, sha256: string, executable: boolean}[]} files - The files that were copied into it.
 * @returns {string[] | null} The paths in order; null when the disk does not let anybody tell.
 */
export const differencesIn = (target, files) => {
  const due = new Map(files.map((file) => [file.path, file]));
  const isAsCopied = (path, file) => {
    const stats = statsAt(join(target, path));
    return file !== undefined && stats?.isFile() === true && Boolean(stats.mode & 0o100n) === file.executable && holds(join(target, path), stats, file.sha256);
  };
  const visit = (folder) => {
    const entries = readdirSync(join(target, folder), { withFileTypes: true });
    // A folder is copied only for a file in it.
    if (entries.length === 0 && folder !== '') return [folder];
    return entries.flatMap((entry) => {
      const path = `${folder}${entry.name}`;
      if (entry.isDirectory()) return visit(`${path}/`);
      const file = due.get(path);
      due.delete(path);
      return isOfFinder(entry.name) || isAsCopied(path, file) ? [] : [path];
    });
  };
  const found = onDisk(() => visit(''));
  return Array.isArray(found) ? inOrder([...found, ...due.keys()]) : null;
};

/**
 * Removes the files that were copied into a folder, and the folders in it that are empty then.
 *
 * Whatever else lies there stays: what somebody added, a file that no longer holds what was copied,
 * and the folder itself. A place that the disk does not give free stays as well, and the others go.
 * No program may work in the copy any more.
 *
 * SAFETY: a command could put a link in the place of a folder, and below it lie files of somebody
 * else. So each folder is looked at from the top down, and nothing goes below one that is not a folder.
 *
 * @param {string} target - The folder of the copy.
 * @param {Iterable<{path: string, sha256?: string}>} files - The files that were copied into it, each with the digest of its content. One without a digest goes whatever it holds, for a copy that was never handed out.
 * @returns {void}
 */
export const emptyCopy = (target, files) => {
  const folders = new Map([['.', statsAt(target)?.isDirectory() === true]]);
  const isFolder = (folder) => {
    if (!folders.has(folder)) folders.set(folder, isFolder(dirname(folder)) && statsAt(join(target, folder))?.isDirectory() === true);
    return folders.get(folder);
  };
  for (const { path, sha256 } of files) {
    const place = join(target, path);
    onDisk(() => {
      const stats = isFolder(dirname(path)) ? statsAt(place) : undefined;
      if (stats?.isFile() && (sha256 === undefined || holds(place, stats, sha256))) unlinkSync(place);
    });
  }
  const deepestFirst = Array.from(folders.keys()).filter((folder) => folder !== '.' && isFolder(folder)).sort((one, other) => other.length - one.length);
  for (const folder of deepestFirst) onDisk(() => removeEmpty(join(target, folder)));
};

/**
 * Opens a folder for the copy of a view.
 *
 * @param {string} target - An empty private folder.
 * @returns {Copy} The copy. Each of its functions throws a `CopyError` when the disk refuses, with the code `EEXIST` when the disk takes two names for one.
 */
export const copyInto = (target) => {
  const files = new Set();
  // How many files and folders each folder of the copy holds.
  const held = new Map([['.', 0]]);
  const count = (folder, step) => held.set(folder, held.get(folder) + step).get(folder);

  const makeFolder = (folder) => {
    if (held.has(folder)) return;
    makeFolder(dirname(folder));
    // WHY: not recursive, so a folder that is there already under another spelling is an error and is not shared by two folders of the project.
    mkdirSync(join(target, folder), { mode: 0o700 });
    held.set(folder, 0);
    count(dirname(folder), 1);
  };

  // WHY: an empty folder that stays could take the place of a file, or keep a name in a spelling that the project no longer has.
  const takeFrom = (folder) => {
    if (count(folder, -1) > 0 || folder === '.') return;
    rmdirSync(join(target, folder));
    held.delete(folder);
    takeFrom(dirname(folder));
  };

  return {
    begin: (path) => inCopy(() => {
      makeFolder(dirname(path));
      const fd = openSync(join(target, path), 'wx', 0o600);
      files.add(path);
      count(dirname(path), 1);
      return {
        write: (chunk) => inCopy(() => writeFileSync(fd, chunk)),
        finish: (executable) => inCopy(() => fchmodSync(fd, executable ? 0o700 : 0o600)),
        close: () => inCopy(() => closeSync(fd)),
      };
    }),
    discard: (path) => inCopy(() => {
      if (!files.delete(path)) return;
      unlinkSync(join(target, path));
      takeFrom(dirname(path));
    }),
    clear: () => emptyCopy(target, Array.from(files, (path) => ({ path }))),
  };
};
