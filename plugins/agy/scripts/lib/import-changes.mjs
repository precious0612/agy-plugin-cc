// SPDX-License-Identifier: Apache-2.0
/** @file Puts a sealed set of changes into the project: only when nothing has moved there, one file after the other, and never over somebody else's work. */

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasTwins, reversed, standingOf } from './changeset.mjs';
import { withChangeset, writeChangeset } from './changeset-file.mjs';
import { inAnyOrder } from './measure.mjs';
import { pacer } from './pacer.mjs';
import { storedOrNull } from './path-trust.mjs';
import { changed, isChange, stampOf } from './read-whole.mjs';
import { Refused, refuse, stop } from './refusal.mjs';
import { readState } from './take-changes.mjs';
import { foldersAbove } from './view-rule.mjs';

const STAGING = '.agy-import-';
const SECOND_NAME = 'second-name';
const ALL_CAN_RUN = 0o111;
const PERMISSIONS = 0o777;

const isMissing = ({ code }) => code === 'ENOENT' || code === 'ENOTDIR';

const lookAt = (place) => {
  try {
    return lstatSync(place, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
};

/**
 * Examines the folders on the way to a path.
 *
 * @returns {'open' | 'absent' | 'blocked'} Whether they are ordinary folders, whether one of them is missing, or whether something else lies there.
 */
const wayTo = ({ root, device, changed: own }, path) => {
  for (const folder of foldersAbove(path).map((entry) => entry.slice(0, -1))) {
    const place = join(root, folder);
    const stats = lookAt(place);
    if (stats === null) return 'absent';
    // A file lies there rightly when this set itself exchanges a file and a folder.
    if (stats.isFile() && own.has(folder)) return 'absent';
    if (!stats.isDirectory() || storedOrNull(place) !== place) return 'blocked';
    if (stats.dev !== device) stop('import_unsupported', 'A changed file lies on another disk than the project.');
    if (existsSync(join(place, '.git'))) stop('import_unsupported', 'A changed file lies in a submodule or in a separate repository.');
  }
  return 'open';
};

// Tells whether a folder goes with the files that this set deletes. One that is empty goes only when this set has a file in it, so an empty folder of the user stays.
const isEmptied = (project, folder) => {
  for (const bytes of inAnyOrder(join(project.root, folder))) {
    const path = `${folder}/${bytes.toString('utf8')}`;
    const isGoing = lookAt(join(project.root, path))?.isDirectory() ? isEmptied(project, path) : project.deleted.has(path);
    if (!isGoing) return false;
  }
  return project.emptied.has(folder);
};

const NO_FILE = Object.freeze({ state: null, stats: null });
const NO_ORDINARY_FILE = Object.freeze({ state: undefined, stats: null });

/**
 * Looks at a changed path in the project.
 *
 * @returns {Promise<{state: import('./changeset.mjs').FileState | null | undefined, stats: import('node:fs').BigIntStats | null}>} The state, which is null for no file and undefined for something that is no ordinary file under exactly this name; and what the system said about the file.
 */
const lookFor = async (project, { path, after }) => {
  const way = wayTo(project, path);
  if (way !== 'open') return way === 'absent' ? NO_FILE : NO_ORDINARY_FILE;
  const place = join(project.root, path);
  const stats = lookAt(place);
  if (stats === null) return NO_FILE;
  // Where a folder lies there is no file, which is all that a deletion wants. A new file needs the place itself.
  if (stats.isDirectory()) return after === null || isEmptied(project, path) ? NO_FILE : NO_ORDINARY_FILE;
  return stats.isFile() && storedOrNull(place) === place ? { state: await readState(place, stats, project.breathe), stats } : NO_ORDINARY_FILE;
};

const examine = async (project, changes, look = lookFor) => {
  const found = { done: [], due: [], moved: [] };
  for (const change of changes) found[standingOf(change, (await look(project, change)).state)].push(change);
  return found;
};

// After the first change no error may hide what is in place, so a path that cannot be examined is unsure.
const lookOrDoubt = (project, change) => lookFor(project, change).catch(() => NO_ORDINARY_FILE);

const modeFor = (root, { path, before, after }) => {
  if (before === null) return null;
  const mode = lstatSync(join(root, path)).mode & PERMISSIONS;
  if (before.executable === after.executable) return mode;
  // Whoever may read the file may also run it, as git does it.
  return after.executable ? mode | ((mode & 0o444) >> 2) : mode & ~ALL_CAN_RUN;
};

// Writes every new content beside the project's files, so that putting one in place is a single step.
const stage = async ({ folder, places }, root, changes, set, breathe) => {
  mkdirSync(folder, { mode: 0o700 });
  for (const change of changes.filter(({ after }) => after !== null)) {
    const place = join(folder, String(places.size));
    const fd = openSync(place, 'wx', change.after.executable ? 0o777 : 0o666);
    places.set(change.path, place);
    try {
      for (const part of set.partsOf(change.after.sha256)) {
        writeFileSync(fd, part);
        await breathe();
      }
      const mode = modeFor(root, change);
      if (mode !== null) fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  // WHY: a new file is put in place by a second name, which never replaces a file that somebody else made meanwhile. A disk that cannot do that must show it before anything is changed.
  const [first] = places.values();
  if (first !== undefined) linkSync(first, join(folder, SECOND_NAME));
};

const isRemoved = (remove, place) => {
  try {
    remove(place);
    return true;
  } catch {
    return false;
  }
};

// Removes what was staged. Gives the name of the folder when it is still there.
const clearStaging = (root, { folder, places }) => {
  for (const place of [...places.values(), join(folder, SECOND_NAME)]) isRemoved(unlinkSync, place);
  isRemoved(rmdirSync, folder);
  return existsSync(folder) ? folder.slice(root.length + 1) : null;
};

// A folder that is empty now goes as well, as with git. One that still holds something stays, and so does the project folder itself.
const removeEmptyFolders = (root, path) => {
  const folder = dirname(path);
  if (folder !== '.' && isRemoved(rmdirSync, join(root, folder))) removeEmptyFolders(root, folder);
};

// Removes the folders in the place of a new file. They held nothing but files that this set deletes.
const removeFolders = (place) => {
  for (const bytes of Array.from(inAnyOrder(place))) removeFolders(join(place, bytes.toString('utf8')));
  rmdirSync(place);
};

const putInPlace = (root, { path, before, after }, { place, stats }) => {
  const target = join(root, path);
  if (before === null) {
    if (lookAt(target)?.isDirectory()) removeFolders(target);
    mkdirSync(dirname(target), { recursive: true });
    if (storedOrNull(dirname(target)) !== dirname(target)) throw changed();
    linkSync(place, target);
    return;
  }
  // WHY: the content was read a moment ago. From this comparison to the next call nothing else runs here, so for somebody else's work only the time of one call of the system is left.
  if (storedOrNull(target) !== target || stampOf(lstatSync(target, { bigint: true })) !== stampOf(stats)) throw changed();
  if (after === null) unlinkSync(target);
  else renameSync(place, target);
};

const MOVED = 'A file of the project changed meanwhile.';
const BY_SOMEBODY_ELSE = Object.freeze(['EEXIST', 'ENOTEMPTY']);

const reasonFor = (error) => {
  if (error instanceof Refused) return error.refusal.reason;
  if (typeof error.code !== 'string') throw error;
  return isChange(error) || BY_SOMEBODY_ELSE.includes(error.code) ? MOVED : `The disk refused a change (${error.code}).`;
};

/**
 * Puts changes in place until one meets something unexpected.
 *
 * @returns {Promise<{own: Set<string>, stopped: string | null}>} The paths that were put in place here, and why it stopped, or null when it went through.
 */
const putAll = async (project, due, places) => {
  // Deleted files go first, because a folder can take the place of a file, and a file that of a folder.
  const inTurn = [...due.filter(({ after }) => after === null), ...due.filter(({ after }) => after !== null)];
  const own = new Set();
  for (const change of inTurn) {
    try {
      const { state, stats } = await lookFor(project, change);
      const standing = standingOf(change, state);
      if (standing === 'moved') return { own, stopped: MOVED };
      // Somebody can have made the same change meanwhile. Then it is theirs.
      if (standing === 'done') continue;
      putInPlace(project.root, change, { place: places.get(change.path), stats });
      own.add(change.path);
    } catch (error) {
      return { own, stopped: reasonFor(error) };
    }
  }
  return { own, stopped: null };
};

const pathsOf = (changes) => changes.map(({ path }) => path);

/**
 * What an import did. Every changed path is in exactly one list.
 *
 * @typedef {object} ImportReport
 * @property {string[]} written - Put in place by this import.
 * @property {string[]} already - In place, but not by this import.
 * @property {string[]} open - Still as before the import.
 * @property {string[]} unsure - Neither the old nor the new state lies there now.
 * @property {string[]} own - Every path that this import touched, also when nobody can tell any more what lies there.
 * @property {string | null} recovery - The digest of the set of changes that leads back, or null when nothing was to be done. Whoever goes back imports only the paths in `own`, because the others are not the work of this import.
 * @property {string | null} left - The name of a folder with staged files that could not be removed from the project.
 */

const importInto = async (project, set, changes, recovery) => {
  const { root, breathe } = project;
  const { done, due, moved } = await examine(project, changes);
  if (moved.length > 0) return { ...refuse('project_moved', `${moved.length} of ${changes.length} changed files are no longer as the run found them. Nothing was written.`), moved: pathsOf(moved) };
  if (due.length === 0) return { ok: true, written: [], already: pathsOf(done), open: [], unsure: [], own: [], recovery: null, left: null };

  const staged = { folder: join(root, `${STAGING}${randomBytes(8).toString('hex')}`), places: new Map() };
  const prepare = async () => {
    await stage(staged, root, due, set, breathe);
    return writeChangeset(recovery, { base: set.base, changes: reversed(due), problems: [] }, (path) => join(root, path), { breathe, flush: true });
  };
  const digest = await prepare().catch((error) => {
    throw Object.assign(error, { left: clearStaging(root, staged) });
  });
  const { own, stopped } = await putAll(project, due, staged.places);
  const left = clearStaging(root, staged);
  // WHY: only now, because a new file of this set can lie in the same folder, which keeps its permissions then.
  for (const path of project.deleted) removeEmptyFolders(root, path);

  const now = await examine(project, due, lookOrDoubt);
  const isOwn = ({ path }) => own.has(path);
  const already = pathsOf(changes).filter((path) => !own.has(path) && [...done, ...now.done].some((change) => change.path === path));
  const report = { written: pathsOf(now.done.filter(isOwn)), already, open: pathsOf(now.due), unsure: pathsOf(now.moved), own: pathsOf(due.filter(isOwn)), recovery: digest, left };
  if (stopped === null && now.done.length === due.length) return { ok: true, ...report };
  return { ...refuse('import_stopped', `${stopped ?? 'A file of the project changed right after it was written.'} ${report.written.length} of ${due.length} changes were put in place.`), ...report };
};

// Turns an error before the first change into a refusal. A mistake in the program itself is thrown on.
const refusalFor = (error) => {
  if (error instanceof Refused) return error.refusal;
  if (typeof error.code !== 'string' || error.code.startsWith('ERR_')) throw error;
  return error.code === changed().code ? refuse('project_moved', 'A file changed while it was examined. Nothing was written.') : refuse('import_unsupported', `A file cannot be read or prepared (${error.code}). Nothing was written.`);
};

/**
 * Imports an approved set of changes into the project.
 *
 * Before the first write every changed path is compared with the state that the run found. If one
 * has moved, nothing is written. Before the first change the old contents go into the recovery file,
 * as a set of changes of its own that leads back. If something moves later, the import stops there.
 * Nothing is undone by itself, because that could destroy what somebody else did meanwhile.
 *
 * Importing again is safe: what is in place already is left alone, and the rest is done.
 *
 * @param {string} workspace - The project folder. No other import may work on it at the same time.
 * @param {{place: string, digest: string}} approved - The file with the set, and the digest that was approved.
 * @param {{recovery: string, only?: readonly string[]}} call - An empty file for the way back, outside of the project; and the paths to import, when it is not the whole set.
 * @returns {Promise<({ok: true} & ImportReport) | (import('./refusal.mjs').Refusal & {moved?: string[], left?: string | null}) | (import('./refusal.mjs').Refusal & ImportReport)>} The report; a refusal before any file of the project was changed, with the moved paths and the folder that could not be removed, where there are any; or a refusal with the report when it stopped on the way.
 */
export const importChanges = async (workspace, { place, digest }, { recovery, only }) => {
  try {
    return await withChangeset(place, digest, async (set) => {
      if (set.problems.length > 0) return refuse('changes_unimportable', `${set.problems.length} changes may not go into the project.`);
      const changes = only === undefined ? set.changes : set.changes.filter(({ path }) => only.includes(path));
      if (hasTwins(changes)) return refuse('import_unsupported', 'Two changed files have names that differ only in letter case or accents. Nothing was written.');
      const root = storedOrNull(workspace);
      const stats = root === null ? null : lstatSync(root, { bigint: true });
      if (!stats?.isDirectory()) return refuse('import_unsupported', 'The project folder does not exist.');
      const deleted = new Set(pathsOf(changes.filter(({ after }) => after === null)));
      // Also the folders of changes that are not wanted now, because an import that broke off can have left them empty.
      const emptied = new Set(pathsOf(set.changes).flatMap(foldersAbove).map((folder) => folder.slice(0, -1)));
      return importInto({ root, device: stats.dev, changed: new Set(pathsOf(changes)), deleted, emptied, breathe: pacer() }, set, changes, recovery);
    });
  } catch (error) {
    // Until here every file of the project is as it was, because errors after the first change end in a report.
    return { ...refusalFor(error), ...(error.left ? { left: error.left } : {}) };
  }
};
