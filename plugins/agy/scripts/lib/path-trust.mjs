// SPDX-License-Identifier: Apache-2.0
/** @file Finds out who can change where a path leads, and whether two places lie inside each other. */

import { readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/** The user id of the administrator. */
export const ADMINISTRATOR = 0;

const MOST_LINKS = 40;
const WRITE_BY_OTHERS = 0o002;
const WRITE_BY_GROUP = 0o020;
const STICKY = 0o1000;

/**
 * Tells whether others than the owner can write.
 *
 * Many Linux systems give each user a group of the same number and make new folders writable for
 * it. Such a group counts as the owner here, although its members are not known.
 *
 * @param {import('node:fs').Stats} stats - What the system says about a file or folder.
 * @returns {boolean} True when the group or everybody can write.
 */
export const isShared = ({ mode, uid, gid }) => (mode & WRITE_BY_OTHERS) !== 0 || ((mode & WRITE_BY_GROUP) !== 0 && gid !== uid);

/**
 * Looks at everything that decides where a path leads: each folder on the way, each link, and what the links lead to.
 *
 * @param {string} path - An absolute path that exists.
 * @param {(path: string) => import('node:fs').Stats} statsOf - Looks at a path without following a link.
 * @returns {import('node:fs').Stats[]} What the system says, from the root on; the last entry is the place itself.
 * @throws {Error} When something on the way does not exist or the links lead in a circle.
 */
export const wayTo = (path, statsOf) => {
  const walk = (at, [name, ...rest], linksLeft) => {
    if (name === undefined) return [];
    if (name === '..') return walk(dirname(at), rest, linksLeft);
    const next = join(at, name);
    const stats = statsOf(next);
    if (!stats.isSymbolicLink()) return [stats, ...walk(next, rest, linksLeft)];
    if (linksLeft === 0) throw Object.assign(new Error('Too many links.'), { code: 'ELOOP' });
    const target = readlinkSync(next);
    return [stats, ...walk(isAbsolute(target) ? '/' : at, [...target.split('/'), ...rest], linksLeft - 1)];
  };
  return [statsOf('/'), ...walk('/', path.split('/'), MOST_LINKS)];
};

/**
 * Tells whether nobody but the administrator and one user can change where a way leads.
 *
 * @param {import('node:fs').Stats[]} way - The folders and links of the way, without the place itself.
 * @param {number} user - The user id that may.
 * @returns {boolean} False when somebody else owns a part or can replace one.
 */
export const isSafeWay = (way, user) =>
  // WHY: the mode of a link means nothing. The sticky bit keeps others from replacing entries that are not theirs, as in /tmp.
  way.every((stats) => [ADMINISTRATOR, user].includes(stats.uid) && (stats.isSymbolicLink() || !isShared(stats) || (stats.mode & STICKY) !== 0));

/**
 * Tells whether one user can change no part of a way, not even through a group.
 *
 * @param {import('node:fs').Stats[]} way - The folders and links, with the place itself.
 * @param {number} user - The user id that must not.
 * @returns {boolean} True only when the user owns no part and no part is writable for a group or for everybody.
 */
export const isBeyond = (way, user) =>
  // WHY: the members of a group are not visible here, so any group could hold the user.
  way.every((stats) => stats.uid !== user && (stats.isSymbolicLink() || (stats.mode & (WRITE_BY_GROUP | WRITE_BY_OTHERS)) === 0));

/**
 * Resolves a path to the form that the file system stores, with every link followed and the stored letter case.
 *
 * @param {string} path - An absolute path.
 * @returns {string | null} The stored path, or null when nothing is there.
 */
export const storedOrNull = (path) => {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
};

// WHY: one folder can have two names, for example below /System/Volumes/Data on macOS or through a bind mount on Linux, so only the identity tells.
const identities = (path) => {
  const { dev, ino } = statSync(path, { bigint: true });
  return [`${dev}:${ino}`, ...(path === '/' ? [] : identities(dirname(path)))];
};

/**
 * Tells whether a place is a folder itself or lies somewhere below it, under whichever name.
 *
 * @param {string} place - The stored path of an existing place.
 * @param {string} folder - The stored path of an existing folder.
 * @returns {boolean} True for the folder itself and everything below it.
 */
export const isInside = (place, folder) => identities(place).includes(identities(folder)[0]);
