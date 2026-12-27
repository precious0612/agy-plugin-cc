// SPDX-License-Identifier: Apache-2.0
/** @file Finds the installed agy by the files alone and reads the file identity of its program. It starts nothing. */

import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { storedOrNull } from './path-trust.mjs';

const NAME = 'agy';

/**
 * The file identity of a program, which changes when an update replaces the file.
 *
 * @typedef {{size: number, mtimeMs: number, dev: number, ino: number}} BinaryIdentity
 */

/**
 * One place where agy could be, with its verdict.
 *
 * @typedef {object} CandidateVerdict
 * @property {string} path - The path as the source names it.
 * @property {string | null} realPath - The real path, or null for a broken link.
 * @property {'configured' | 'path' | 'default'} source - Where the path came from.
 * @property {string | null} reason - Why it is skipped: wrong_name, broken_link, ide_folder or not_executable; null for a program that can be used.
 */

/**
 * Reads the file identity of a program.
 *
 * @param {string} path - The path.
 * @returns {BinaryIdentity | null} The identity, or null when the file cannot be read.
 */
export const binaryIdentity = (path) => {
  try {
    const stats = statSync(path);
    return { size: stats.size, mtimeMs: stats.mtimeMs, dev: stats.dev, ino: stats.ino };
  } catch {
    return null;
  }
};

/**
 * Tells whether two identities name the same unchanged file.
 *
 * @param {BinaryIdentity | null} left - The first identity.
 * @param {BinaryIdentity | null} right - The second identity.
 * @returns {boolean} True when both exist and match in every field.
 */
export const sameIdentity = (left, right) =>
  Boolean(left && right) &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.dev === right.dev &&
  left.ino === right.ino;

// The desktop app brings a program of the same name, which belongs to the app.
const isOfTheApp = (realPath, home) => realPath.split('/').some((part) => part.endsWith('.app')) || Boolean(home && realPath.startsWith(join(home, '.antigravity/')));

const isThere = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

const listed = ({ PATH = '', HOME: home }) => {
  // WHY: what a relative or empty entry means depends on the folder of the caller, so it could name a program of a project.
  const onPath = PATH.split(':').filter((folder) => isAbsolute(folder)).map((folder) => ({ path: join(folder, NAME), source: 'path' }));
  const places = home ? [...onPath, { path: join(home, '.local', 'bin', NAME), source: 'default' }] : onPath;
  const ignored = home ? join(home, '.gemini', 'bin', NAME) : null;
  const isFirst = ({ path }, index) => places.findIndex((place) => place.path === path) === index;
  return places.filter((place, index) => place.path !== ignored && isFirst(place, index) && isThere(place.path));
};

const isProgram = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const fileVerdict = (path, home) => {
  if (basename(path) !== NAME) return { reason: 'wrong_name', realPath: null };
  const realPath = storedOrNull(path);
  if (!realPath) return { reason: 'broken_link', realPath: null };
  if (isOfTheApp(realPath, home)) return { reason: 'ide_folder', realPath };
  return { reason: isProgram(realPath) ? null : 'not_executable', realPath };
};

/**
 * Lists every place where agy could be, with a verdict for each.
 *
 * A path that the installation names is the only one that counts. Otherwise the order is the absolute
 * entries of PATH, then the documented default folder. The copy under `~/.gemini/bin` is ignored.
 *
 * @param {Record<string, string | undefined>} env - The environment to resolve from.
 * @param {{configured?: string | null}} [installation] - The path that the installation names, or null.
 * @returns {CandidateVerdict[]} The verdicts in resolution order.
 */
export const resolve = (env, { configured = null } = {}) => {
  const places = configured === null ? listed(env) : [{ path: configured, source: 'configured' }];
  return places.map(({ path, source }) => ({ path, source, ...fileVerdict(path, env.HOME) }));
};
