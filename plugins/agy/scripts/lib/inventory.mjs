// SPDX-License-Identifier: Apache-2.0
/** @file Lists what lies in a project and reads its protected files, and names everything that it could not see. The project is only read. */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { inOrder } from './canonical.mjs';
import { inAnyOrder } from './measure.mjs';
import { pacer } from './pacer.mjs';
import { isListed, isProtected } from './protected-rule.mjs';
import { chunksOf, isChange, isDenied, stampOf } from './read-whole.mjs';

/**
 * The most that a listing holds, unless a deployment sets other limits: ordinary entries, all names that are looked at for protected files, and the bytes of protected files that are read as a whole.
 *
 * @type {Readonly<{entries: number, names: number, bytes: number}>}
 */
export const INVENTORY_LIMITS = Object.freeze({ entries: 200_000, names: 2_000_000, bytes: 4 * 1024 ** 3 });

const MOST_DEPTH = 100;
// WHY: some disks note times in steps of up to two seconds, so a change right after another one can leave no trace in them.
const SETTLED_MS = 2100;

// WHY: the times of a folder change with every entry in it, and those are listed themselves.
const ordinaryStamp = (stats) => (stats.isDirectory() ? `folder:${stats.mode}` : stampOf(stats));

const digestAt = async (place, stats, breathe) => {
  const hash = createHash('sha256');
  const parts = stats.isSymbolicLink() ? [readlinkSync(place, { encoding: 'buffer' })] : chunksOf(place, stats);
  for (const part of parts) {
    hash.update(part);
    await breathe();
  }
  return hash.digest('hex');
};

const hasContent = (stats) => stats.isFile() || stats.isSymbolicLink();

// Tells where the repository of a project lies, because its settings can only be looked at inside of the project folder.
const repositoryOf = (root) => {
  const place = join(root, '.git');
  const stats = lstatSync(place, { throwIfNoEntry: false });
  if (stats === undefined) return 'none';
  if (!stats.isDirectory()) return 'elsewhere';
  return existsSync(join(place, 'modules')) ? 'with_submodules' : 'inside';
};

/**
 * Lists a project.
 *
 * Protected files are found and read whatever git ignores and however many ordinary entries there
 * are. A protected file whose identity, size and times are as in an earlier listing is not read again.
 * No link is followed; a protected link is compared by the place it leads to. The inner data of git
 * is left out, apart from its settings and hooks.
 *
 * @param {string} root - The real path of the project folder.
 * @param {object} [call] - The circumstances of the call.
 * @param {readonly string[]} [call.added] - Further protected files, and folders with a slash at their end.
 * @param {import('./inventory-rule.mjs').Inventory | null} [call.earlier] - An earlier listing of the same project.
 * @param {Partial<typeof INVENTORY_LIMITS>} [call.limits] - The limits that differ from the usual ones.
 * @returns {Promise<import('./inventory-rule.mjs').Inventory>} The listing. Whatever could not be seen is named in its coverage.
 * @throws {Error} When the project folder itself cannot be read.
 */
export const takeInventory = async (root, { added = [], earlier = null, limits = {} } = {}) => {
  const most = { ...INVENTORY_LIMITS, ...limits };
  const breathe = pacer();
  const [ordinary, guarded, unreadable] = [new Map(), new Map(), []];
  const coverage = { seen: 0, cut: null, byTimes: 0, git: repositoryOf(root) };
  let bytes = 0n;

  // Runs a step on a place that can vanish or be closed at any time.
  const orName = async (path, act) => {
    try {
      await act();
    } catch (error) {
      if (isDenied(error)) unreadable.push(path);
      else if (!isChange(error)) throw error;
    }
  };

  const guard = async (path, place, stats) => {
    const stamp = stampOf(stats);
    const known = earlier?.protected[path];
    const isSettled = Date.now() - Number(stats.ctimeMs) > SETTLED_MS;
    if (known?.stamp === stamp && known.isSettled && known.sha256 !== null) {
      guarded.set(path, { ...known });
      return;
    }
    const looked = { stamp, mode: String(stats.mode), isSettled };
    // The file is listed before it is read, so that one that cannot be read is no missing one.
    guarded.set(path, { ...looked, sha256: null });
    if (!hasContent(stats)) return;
    if (bytes + stats.size > BigInt(most.bytes)) {
      coverage.byTimes += 1;
      return;
    }
    bytes += stats.size;
    try {
      guarded.set(path, { ...looked, sha256: await digestAt(place, stats, breathe) });
    } catch (error) {
      if (!isChange(error)) throw error;
      // Something writes in it right now, so nobody can say what it holds.
      unreadable.push(path);
    }
  };

  const visit = async (folder, name, folders) => {
    const path = `${folder.path}${name.toString('utf8')}`;
    if (!isListed(path)) return;
    // Two names that are no text can look the same here, so none of them is compared.
    if (!Buffer.from(name.toString('utf8')).equals(name)) {
      unreadable.push(path);
      return;
    }
    const place = join(root, path);
    const stats = lstatSync(place, { bigint: true });
    if (stats.isDirectory()) {
      if (folder.depth === MOST_DEPTH) unreadable.push(`${path}/`);
      else folders.push({ path: `${path}/`, depth: folder.depth + 1 });
    }
    if (!stats.isDirectory() && isProtected(path, added)) await guard(path, place, stats);
    else if (ordinary.size < most.entries) ordinary.set(path, ordinaryStamp(stats));
    else coverage.cut ??= 'entries';
  };

  const folders = [];
  const enter = async (folder) => {
    for (const name of inAnyOrder(join(root, folder.path))) {
      if (coverage.seen === most.names) {
        coverage.cut = 'names';
        return;
      }
      coverage.seen += 1;
      await orName(`${folder.path}${name.toString('utf8')}`, () => visit(folder, name, folders));
      await breathe();
    }
  };

  // Nothing is excused for the project folder itself: when it is closed or gone, there is no listing.
  await enter({ path: '', depth: 0 });
  while (folders.length > 0 && coverage.cut !== 'names') {
    const folder = folders.pop();
    await orName(folder.path, () => enter(folder));
  }
  return { ordinary: Object.fromEntries(ordinary), protected: Object.fromEntries(guarded), coverage: { ...coverage, unreadable: inOrder(unreadable) } };
};
