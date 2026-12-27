// SPDX-License-Identifier: Apache-2.0
/** @file Asks git about the history of a project and about its rules for single files. It never lets git read the content of a file, except the files that hold these rules. */

import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ask, gitFrom, listOf } from './git-call.mjs';
import { ENTRY as INDEX_ENTRY, LINK_MODE, NOT_CHECKED_OUT, isSamePlace, relativeIn } from './git-classes.mjs';
import { stop } from './refusal.mjs';

const ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ENTRY = /^(?<mode>\d{6}) (?<type>\S+) (?<id>[0-9a-f]+) +(?<size>\d+|-)\t(?<path>.+)$/s;
const LINE_BREAK = 0x0a;
const FOLDER_LINE = 'worktree ';
// The values of `core.autocrlf` with which git writes other line ends than the disk has.
const CONVERTS = /^(?:true|yes|on|1|input)$/i;
const UNSET = 'unspecified';

// Where a branch usually begins, in the order in which it is looked for.
const USUAL_BASES = Object.freeze(['origin/HEAD', 'main', 'master', 'trunk', 'origin/main', 'origin/master']);

const unsure = () => stop('view_unavailable', 'Git gives no sure answer about the history of this project.', 'Run "git log" in the project and remove the cause of its error or its delay. A history that is only partly on this disk cannot be used.');

const hasLink = (folder) => existsSync(folder) && readdirSync(folder, { withFileTypes: true }).some((entry) => entry.isSymbolicLink());

// Tells whether a store of objects holds everything itself.
const isWholeStore = (store) => !lstatSync(store).isSymbolicLink() && !hasLink(store) && !hasLink(join(store, 'pack')) && !existsSync(join(store, 'info', 'alternates'));

/**
 * A file, a link or a submodule in a commit.
 *
 * @typedef {object} Recorded
 * @property {string} path - The path in the project.
 * @property {string} mode - The mode as git writes it, such as `100644`.
 * @property {string} type - `blob`, or `commit` for a submodule.
 * @property {string} id - The id of its content.
 * @property {number} size - The bytes of the content; not a number for a submodule.
 */

/**
 * The questions to a history. All paths are relative to the project. Each question throws a `Refused` when git gives no sure answer.
 *
 * @typedef {object} History
 * @property {() => Promise<boolean>} isOwn - Whether the history belongs to the project and lies in it as a whole, or in the repository of which the project is a worktree.
 * @property {(name: string) => Promise<string | null>} commitAt - The commit behind a name.
 * @property {() => Promise<{name: string, commit: string} | null>} usualBase - The first usual base that exists.
 * @property {(one: string, other: string) => Promise<string | null>} ancestorOf - The last common commit of two.
 * @property {(commit: string) => Promise<Recorded[]>} filesAt - The entries of a commit.
 * @property {(ids: readonly string[]) => Promise<Map<string, Buffer>>} contentsOf - The contents by their ids.
 * @property {() => Promise<{path: string, type: string, id: string, isSparse: boolean}[]>} keptNow - What git keeps at this moment, whether it is committed or not; `isSparse` for a file that it has left out of the folder on purpose.
 * @property {(paths: readonly string[]) => Promise<Set<string>>} ignoredAmong - Those of some paths that git ignores and does not keep.
 * @property {(paths: readonly string[]) => Promise<Set<string>>} freeEndsAmong - Those of some paths in which git takes other line ends for no change.
 */

/**
 * Opens the history of a repository. All questions together have one time limit.
 *
 * @param {import('./git-classes.mjs').Asked} place - The repository and the project in it.
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @param {number} timeoutMs - The time limit in milliseconds.
 * @returns {History} The questions.
 */
export const historyOf = ({ top, within }, env, timeoutMs) => {
  const call = { ...gitFrom(env), until: performance.now() + timeoutMs };
  const relativeTo = relativeIn(within);
  const say = async (args, input) => {
    const answer = await ask(top, args, { ...call, input });
    return answer.code === null ? unsure() : answer;
  };
  const listIn = (answer) => listOf(answer) ?? unsure();
  // Git ends with 1 when there is no such commit, and with another number when it could not find out.
  const idIn = ({ code, bytes }) => {
    if (code === 1) return null;
    const id = bytes.toString('utf8').trim();
    return code === 0 && ID.test(id) ? id : unsure();
  };

  // SAFETY: the `.git` of a stranger can lead to any other repository of the user, whose files would then go out as deleted ones. Git writes down in a repository which folders belong to it, and a stranger cannot write there.
  const isOwn = async () => {
    const [folders, store] = [await say(['worktree', 'list', '--porcelain']), await say(['rev-parse', '--git-path', 'objects'])];
    if (folders.code !== 0 || store.code !== 0) return unsure();
    const listed = folders.bytes.toString('utf8').split('\n').filter((line) => line.startsWith(FOLDER_LINE));
    return listed.some((line) => isSamePlace(line.slice(FOLDER_LINE.length), top)) && isWholeStore(resolve(top, store.bytes.toString('utf8').trimEnd()));
  };

  const commitAt = async (name) => idIn(await say(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]));

  const usualBase = async () => {
    for (const name of USUAL_BASES) {
      const commit = await commitAt(name);
      if (commit !== null) return { name, commit };
    }
    return null;
  };

  const ancestorOf = async (one, other) => idIn(await say(['merge-base', one, other]));

  const filesAt = async (commit) => listIn(await say(['ls-tree', '-r', '-l', '-z', '--full-tree', commit])).flatMap((entry) => {
    const { path, size, ...rest } = ENTRY.exec(entry).groups;
    return relativeTo(path).map((own) => ({ ...rest, path: own, size: Number(size) }));
  });

  const contentsOf = async (ids) => {
    const contents = new Map();
    if (ids.length === 0) return contents;
    const { code, bytes } = await say(['cat-file', '--batch'], ids.map((id) => `${id}\n`).join(''));
    let at = 0;
    for (const id of ids) {
      const begin = bytes.indexOf(LINE_BREAK, at) + 1;
      const [name, type, size] = bytes.toString('utf8', at, begin - 1).split(' ');
      if (code !== 0 || name !== id || type !== 'blob') return unsure();
      contents.set(id, bytes.subarray(begin, begin + Number(size)));
      at = begin + Number(size) + 1;
    }
    return contents;
  };

  const keptNow = async () => listIn(await say(['ls-files', '--stage', '-t', '-z'])).flatMap((entry) => {
    const { tag, mode, id, path } = INDEX_ENTRY.exec(entry).groups;
    return relativeTo(path).map((own) => ({ path: own, type: mode === LINK_MODE ? 'commit' : 'blob', id, isSparse: tag === NOT_CHECKED_OUT }));
  });

  // WHY: without the dot git would take a colon at the beginning for an order, and with a slash at the end a rule for the content of a folder would fit the folder too.
  const named = (path) => `./${within}${path.replace(/\/$/, '')}`;
  const inputOf = (paths) => paths.map((path) => `${named(path)}\0`).join('');

  const ignoredAmong = async (paths) => {
    if (paths.length === 0) return new Set();
    const answer = await say(['check-ignore', '--stdin', '-z'], inputOf(paths));
    if (answer.complaints.length > 0) return unsure();
    // Git ends with 1 when it ignores none of them.
    const ignored = new Set(answer.code === 1 ? [] : listIn(answer));
    return new Set(paths.filter((path) => ignored.has(named(path))));
  };

  const freeEndsAmong = async (paths) => {
    if (paths.length === 0) return new Set();
    const setting = await say(['config', '--get', 'core.autocrlf']);
    if (setting.code > 1) return unsure();
    const isUsual = CONVERTS.test(setting.bytes.toString('utf8').trim());
    // For each path git gives two answers of three parts: the path, the attribute and its value.
    const parts = listIn(await say(['check-attr', '--stdin', '-z', 'text', 'eol'], inputOf(paths)));
    if (parts.length !== paths.length * 6) return unsure();
    const isFree = (text, ends) => (text === UNSET && ends === UNSET ? isUsual : text !== 'unset');
    return new Set(paths.filter((_, index) => isFree(parts[index * 6 + 2], parts[index * 6 + 5])));
  };

  return { isOwn, commitAt, usualBase, ancestorOf, filesAt, contentsOf, keptNow, ignoredAmong, freeEndsAmong };
};
