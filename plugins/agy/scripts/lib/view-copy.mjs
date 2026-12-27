// SPDX-License-Identifier: Apache-2.0
/** @file Holds the private copy of a view, so that its folder contains exactly the files that were taken into it. */

import { closeSync, fchmodSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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
 */

/** A copy that keeps nothing, for a view that is only read. */
export const NO_COPY = Object.freeze({ begin: () => ({ write: () => {}, finish: () => {}, close: () => {} }), discard: () => {} });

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
  };
};
