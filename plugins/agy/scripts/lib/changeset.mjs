// SPDX-License-Identifier: Apache-2.0
/** @file Compares a copy before and after a run, and tells which files were added, changed or deleted and what keeps them out of the project. */

import { inOrder } from './canonical.mjs';
import { pathCovers } from './rights.mjs';
import { barredBy, folded } from './view-rule.mjs';

/**
 * What is compared of a file.
 *
 * @typedef {object} FileState
 * @property {number} bytes - The size.
 * @property {string} sha256 - The digest of the content.
 * @property {boolean} executable - Whether the owner can run it.
 */

/**
 * One change of a file. A renamed file is a deleted and an added one.
 *
 * @typedef {object} Change
 * @property {string} path - The path in the project.
 * @property {FileState | null} before - The state before the run; null for an added file.
 * @property {FileState | null} after - The state after the run; null for a deleted file.
 */

/**
 * What keeps a set of changes out of the project.
 *
 * - `outside_right`: the task may not change this path.
 * - `barred`: a name that never belongs to a view, such as a secret or the inner data of git.
 * - `guarded`: a file that steers an agent or its host.
 * - `foreign`: a folder that does not belong to the project, such as another repository or a submodule that is not there.
 * - `kind`: something else than a readable file with an ordinary name.
 *
 * @typedef {{path: string, problem: 'outside_right' | 'barred' | 'guarded' | 'foreign' | 'kind'}} Problem
 */

// WHY: a run could give itself or the next agent more rights, or other instructions, through these files.
const GUARDED_FOLDERS = new Set(['.claude', '.gemini', '.agents', '.agent', '_agents', '_agent']);
const GUARDED_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', 'gemini.md', '.mcp.json', '.gitmodules']);

const stateOf = ({ bytes, sha256, executable }) => ({ bytes, sha256, executable });

/**
 * Tells whether two states of a file are the same.
 *
 * @param {FileState | null} one - A state, or null for no file.
 * @param {FileState | null} two - Another one.
 * @returns {boolean} True when size, content and executable bit are equal, or when both stand for no file.
 */
export const isSameState = (one, two) => (one === null || two === null ? one === two : one.bytes === two.bytes && one.sha256 === two.sha256 && one.executable === two.executable);

/**
 * Lists the changes between two states of a copy.
 *
 * @param {(FileState & {path: string})[]} before - The files at the start of the run.
 * @param {(FileState & {path: string})[]} after - The files after all writers have stopped.
 * @returns {Change[]} The changes in the order of their paths.
 */
export const changesBetween = (before, after) => {
  const [old, now] = [before, after].map((files) => new Map(files.map((file) => [file.path, stateOf(file)])));
  return inOrder([...old.keys(), ...now.keys()])
    .map((path) => ({ path, before: old.get(path) ?? null, after: now.get(path) ?? null }))
    .filter((change) => !isSameState(change.before, change.after));
};

/**
 * Lists the files of a copy after changes.
 *
 * @param {(FileState & {path: string})[]} files - The files before.
 * @param {Change[]} changes - The changes.
 * @returns {(FileState & {path: string})[]} The files afterwards, the changed ones last.
 */
export const filesAfter = (files, changes) => {
  const changed = new Set(changes.map(({ path }) => path));
  return [...files.filter(({ path }) => !changed.has(path)), ...changes.flatMap(({ path, after }) => (after === null ? [] : [{ path, ...after }]))];
};

/**
 * Turns changes around.
 *
 * @param {Change[]} changes - The changes.
 * @returns {Change[]} The changes that lead back.
 */
export const reversed = (changes) => changes.map(({ path, before, after }) => ({ path, before: after, after: before }));

/**
 * Tells whether a change is already in place, still to come, or meets something else.
 *
 * @param {Change} change - The change.
 * @param {FileState | null | undefined} found - The state in the project; null for no file, undefined for something that is no ordinary file.
 * @returns {'done' | 'due' | 'moved'} The standing.
 */
export const standingOf = ({ before, after }, found) => {
  if (found === undefined) return 'moved';
  if (isSameState(found, after)) return 'done';
  return isSameState(found, before) ? 'due' : 'moved';
};

/**
 * Tells whether two changes concern names that some disks take for one.
 *
 * @param {Change[]} changes - The changes.
 * @returns {boolean} True when two paths differ only in letter case, accents or invisible characters.
 */
export const hasTwins = (changes) => new Set(changes.map(({ path }) => folded(path))).size < changes.length;

const isBarred = (segments) => segments.some((name, depth) => barredBy(name, { isFolder: depth < segments.length - 1, isAtTop: false, extensions: true }) !== null);

const isGuarded = (segments) => segments.some((name, depth) => (depth < segments.length - 1 ? GUARDED_FOLDERS : GUARDED_FILES).has(folded(name)));

/**
 * Finds everything that keeps changes out of the project.
 *
 * @param {Change[]} changes - The changes.
 * @param {object} facts - What is known about the copy and the task.
 * @param {string[]} facts.strange - The paths in the copy that are no readable files with an ordinary name.
 * @param {string[]} facts.foreign - The folders that do not belong to the project, each with a slash at its end.
 * @param {readonly string[]} facts.write - The right to write of the task.
 * @returns {Problem[]} Every problem, one for each path; none when all changes may be offered for an import.
 */
export const problemsWith = (changes, { strange, foreign, write }) => {
  const problemOf = (path) => {
    const segments = path.split('/');
    if (isBarred(segments)) return 'barred';
    if (isGuarded(segments)) return 'guarded';
    if (foreign.some((folder) => pathCovers(folder, path))) return 'foreign';
    return write.some((entry) => pathCovers(entry, path)) ? null : 'outside_right';
  };
  return [...strange.map((path) => ({ path, problem: 'kind' })), ...changes.map(({ path }) => ({ path, problem: problemOf(path) }))].filter(({ problem }) => problem !== null);
};
