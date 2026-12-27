// SPDX-License-Identifier: Apache-2.0
/** @file Reads commits, the files in them and their contents from the records of git. It never lets git read a file of the project. */

import { ask, gitFrom, listOf } from './git-call.mjs';
import { stop } from './refusal.mjs';

const ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ENTRY = /^(?<mode>\d{6}) (?<type>\S+) (?<id>[0-9a-f]+) +(?<size>\d+|-)\t(?<path>.+)$/s;
const LINE_BREAK = 0x0a;

// Where a branch usually begins, in the order in which it is looked for.
const USUAL_BASES = Object.freeze(['origin/HEAD', 'main', 'master', 'trunk', 'origin/main', 'origin/master']);

const unsure = () => stop('view_unavailable', 'Git gives no sure answer about the history of this project.', 'Run "git log" in the project and remove the cause of its error or its delay. A history that is only partly on this disk cannot be used.');

/**
 * A file, a link or a submodule in a commit.
 *
 * @typedef {object} Recorded
 * @property {string} path - The path from the top of the repository.
 * @property {string} mode - The mode as git writes it, such as `100644`.
 * @property {string} type - `blob`, or `commit` for a submodule.
 * @property {string} id - The id of its content.
 * @property {number} size - The bytes of the content; not a number for a submodule.
 */

/**
 * Opens the history of a repository. All questions together have one time limit.
 *
 * @param {string} top - The real path of the folder that holds the `.git`.
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @param {number} timeoutMs - The time limit in milliseconds.
 * @returns {{commitAt: (name: string) => Promise<string | null>, usualBase: () => Promise<{name: string, commit: string} | null>, ancestorOf: (one: string, other: string) => Promise<string | null>, filesAt: (commit: string) => Promise<Recorded[]>, contentsOf: (ids: readonly string[]) => Promise<Map<string, Buffer>>}} The questions: the commit behind a name; the first usual base that exists; the last common commit of two; the entries of a commit; and the contents by their ids. Each throws a `Refused` when git gives no sure answer.
 */
export const historyOf = (top, env, timeoutMs) => {
  const call = { ...gitFrom(env), until: performance.now() + timeoutMs };
  const say = async (args, input) => {
    const answer = await ask(top, args, { ...call, input });
    return answer.code === null ? unsure() : answer;
  };
  // Git ends with 1 when there is no such commit, and with another number when it could not find out.
  const idIn = ({ code, bytes }) => {
    if (code === 1) return null;
    const id = bytes.toString('utf8').trim();
    return code === 0 && ID.test(id) ? id : unsure();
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

  const filesAt = async (commit) => {
    const entries = listOf(await say(['ls-tree', '-r', '-l', '-z', '--full-tree', commit]));
    return entries === null ? unsure() : entries.map((entry) => { const { size, ...rest } = ENTRY.exec(entry).groups; return { ...rest, size: Number(size) }; });
  };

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

  return { commitAt, usualBase, ancestorOf, filesAt, contentsOf };
};
