// SPDX-License-Identifier: Apache-2.0
/** @file Creates and recognises places that only the component can enter, and turns an error of the disk into a refusal. */

import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';
import { refuse } from './refusal.mjs';
import { flushFolder } from './state.mjs';

/**
 * Tells whether only one user can enter a folder.
 *
 * @param {import('node:fs').Stats} stats - What the system says about the place itself, without following a link.
 * @param {number} user - The user id.
 * @returns {boolean} False also for a link and a file.
 */
export const isPrivateFolder = (stats, user) => stats.isDirectory() && stats.uid === user && (stats.mode & 0o077) === 0;

// Does what is left of a creation. When that fails, the new thing goes again; an error with `isLeft` tells that not even this worked.
const finish = (rest, remove) => {
  try {
    rest();
  } catch (error) {
    try {
      remove();
    } catch {
      throw Object.assign(error, { isLeft: true });
    }
    throw error;
  }
};

/**
 * Creates a private folder where nothing lies yet.
 *
 * @param {string} path - The path, whose parent exists.
 * @returns {void}
 * @throws {Error} When something lies there, or when the disk refuses it. No new folder is left then, except when the error has `isLeft`.
 */
export const createNewFolder = (path) => {
  mkdirSync(path, { mode: 0o700 });
  finish(() => {
    // WHY: the umask of the process can narrow the mode but never widen it, so chmod states it exactly.
    chmodSync(path, 0o700);
    flushFolder(dirname(path));
  }, () => rmdirSync(path));
};

/**
 * Creates an empty private file where nothing lies yet. It follows no link.
 *
 * @param {string} path - The path, whose parent exists.
 * @returns {void}
 * @throws {Error} When something lies there, or when the disk refuses it. No new file is left then, except when the error has `isLeft`.
 */
export const createNewFile = (path) => {
  const fd = openSync(path, 'wx', 0o600);
  finish(() => closeSync(fd), () => unlinkSync(path));
};

/**
 * Removes a folder when nothing lies in it.
 *
 * @param {string} path - The path.
 * @returns {void}
 * @throws {Error} When the disk refuses it for another reason than its content.
 */
export const removeEmpty = (path) => {
  try {
    rmdirSync(path);
  } catch (error) {
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error;
  }
};

/**
 * Creates a private folder; what already lies there stays as it is.
 *
 * @param {string} path - The path, whose parent exists.
 * @returns {void}
 * @throws {Error} When the disk refuses it.
 */
export const createPrivateFolder = (path) => {
  try {
    createNewFolder(path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
};

/**
 * Creates a private folder on demand and makes sure that it is one.
 *
 * @param {string} path - The path, whose parent exists.
 * @returns {string} The path.
 * @throws {Error} When the disk refuses it, or when something else lies there.
 */
export const privateFolder = (path) => {
  createPrivateFolder(path);
  if (!isPrivateFolder(lstatSync(path), process.getuid())) throw Object.assign(new Error('A folder of the component is open to others.'), { code: 'ENOTPRIVATE' });
  return path;
};

/**
 * Turns an error of the disk into a refusal that names no path.
 *
 * @param {Error & {code?: unknown}} error - The error.
 * @param {'state_unavailable' | 'agy_folder_unavailable' | 'view_unavailable'} [code] - The code of the refusal.
 * @param {string} [folder] - What could not be used.
 * @returns {import('./refusal.mjs').Refusal} The refusal.
 * @throws {Error} The same error when it does not come from the disk.
 */
export const ofDisk = (error, code = 'state_unavailable', folder = 'The data folder') => {
  if (typeof error.code !== 'string' || error.code.startsWith('ERR_')) throw error;
  return refuse(code, `${folder} cannot be used (${error.code}).`);
};

/**
 * Runs a step on the disk, by default on the data folder, and refuses with the code of the error when the disk does not allow it.
 *
 * @template T
 * @param {() => T} step - The step.
 * @param {[code?: 'state_unavailable' | 'agy_folder_unavailable' | 'view_unavailable', folder?: string]} as - The code of the refusal and what could not be used, as `ofDisk` takes them.
 * @returns {T | import('./refusal.mjs').Refusal} The answer of the step, or a refusal that names no path.
 * @throws {Error} Every error that does not come from the disk.
 */
export const onDisk = (step, ...as) => {
  try {
    return step();
  } catch (error) {
    return ofDisk(error, ...as);
  }
};
