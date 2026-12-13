// SPDX-License-Identifier: Apache-2.0
/** @file Lists the entries of the live repository for its drift record and compares two listings. */

import { lstat, opendir } from 'node:fs/promises';
import { join, sep } from 'node:path';

/**
 * The drift fingerprint of a repository.
 *
 * The listing covers every tracked, untracked and ignored entry, follows no link and leaves `.git`
 * out. Beyond the entry budget it keeps counts only, so a comparison then names a partial check.
 *
 * @typedef {object} Fingerprint
 * @property {{path: string, type: 'file' | 'dir' | 'link' | 'other', size: number, mtimeMs: number}[]} entries - The listed entries, sorted by path.
 * @property {number} count - The count of entries seen, including those beyond the budget.
 * @property {number} budget - The entry budget of the listing.
 * @property {boolean} partial - Whether the budget cut the listing.
 */

/** The entry budget of a drift fingerprint; provisional. */
export const DEFAULT_BUDGET = 100_000;

const typeOf = (entry) => {
  if (entry.isSymbolicLink()) return 'link';
  if (entry.isDirectory()) return 'dir';
  if (entry.isFile()) return 'file';
  return 'other';
};

const isExcluded = (absolute, exclude) => exclude.some((folder) => absolute === folder || absolute.startsWith(folder + sep));

const childrenOf = async (root, relative, exclude) => {
  const handle = await opendir(relative ? join(root, relative) : root).catch(() => null);
  if (!handle) return [];
  const children = [];
  for await (const entry of handle) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.name !== '.git' && !isExcluded(join(root, path), exclude)) children.push({ path, type: typeOf(entry) });
  }
  return children;
};

const entryOf = async (root, child) => {
  const stat = await lstat(join(root, child.path)).catch(() => null);
  return stat ? { path: child.path, type: child.type, size: child.type === 'dir' ? 0 : stat.size, mtimeMs: stat.mtimeMs } : null;
};

/**
 * Lists every entry of the repository with type, size and modification time, without following links.
 *
 * The walk leaves every `.git` entry out, and every folder that `exclude` names, such as a state
 * root inside the repository, whose job folders change during every review.
 *
 * @param {string} root - The real path of the repository root.
 * @param {number} [budget] - The entry budget; 100,000 by default.
 * @param {{exclude?: string[]}} [options] - The real paths of the folders that the listing leaves out.
 * @returns {Promise<Fingerprint>} The fingerprint.
 */
export const driftFingerprint = async (root, budget = DEFAULT_BUDGET, options = {}) => {
  const exclude = options.exclude ?? [];
  // PERF: the walk keeps one mutable stack and list, so a listing of 100,000 entries makes no copies per folder.
  const entries = [];
  const pending = [''];
  let count = 0;
  while (pending.length > 0) {
    const children = await childrenOf(root, pending.pop(), exclude);
    count += children.length;
    const room = Math.max(0, budget - entries.length);
    const listed = await Promise.all(children.slice(0, room).map((child) => entryOf(root, child)));
    entries.push(...listed.filter(Boolean));
    pending.push(...children.filter((child) => child.type === 'dir').map((child) => child.path));
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : Number(left.path > right.path)));
  return { entries, count, budget, partial: count > budget };
};

const sameEntry = (left, right) => left.type === right.type && (left.type === 'dir' || (left.size === right.size && left.mtimeMs === right.mtimeMs));

/**
 * Compares two fingerprints of one repository.
 *
 * Folders compare by type only, because a folder's time changes with every entry that it gains or
 * loses, and that entry already shows as added or removed. When a budget cut either listing, only
 * paths listed on both sides count: a listing keeps the first entries of its walk, so one addition
 * early in the walk moves the cut, and a path that only one side lists is no evidence of an
 * addition or a removal. Such a comparison names no added or removed path; it changes on a
 * modified path or on a changed entry count, and the partial mark tells the reader the rest.
 *
 * @param {Fingerprint} before - The fingerprint before the git facts.
 * @param {Fingerprint} after - The fingerprint after the drain.
 * @returns {{changed: boolean, added: string[], removed: string[], modified: string[], partial: boolean}} The difference; `partial` is true when either listing hit its budget.
 */
export const compare = (before, after) => {
  const earlier = new Map(before.entries.map((entry) => [entry.path, entry]));
  const later = new Map(after.entries.map((entry) => [entry.path, entry]));
  const partial = before.partial || after.partial;
  const added = partial ? [] : [...later.keys()].filter((path) => !earlier.has(path));
  const removed = partial ? [] : [...earlier.keys()].filter((path) => !later.has(path));
  const modified = [...later.keys()].filter((path) => earlier.has(path) && !sameEntry(earlier.get(path), later.get(path)));
  return { changed: added.length + removed.length + modified.length > 0 || (partial && before.count !== after.count), added, removed, modified, partial };
};
