// SPDX-License-Identifier: Apache-2.0
/** @file Compares two listings of a project and says how far the comparison reaches. It never calls something unchanged that nobody has seen. */

import { inOrder, textDigest } from './canonical.mjs';
import { isHiddenBy } from './view-rule.mjs';

/**
 * How much of a project a listing has seen.
 *
 * @typedef {object} Coverage
 * @property {number} seen - The number of names that were met.
 * @property {string[]} unreadable - The places that the system did not let the component read; a folder ends with a slash, unless not even its kind could be found out.
 * @property {'entries' | 'names' | null} cut - Why the listing ended early: `entries` when only the ordinary part is shortened, `names` when protected files can be missing as well.
 * @property {number} byTimes - The number of protected files that were too large to read as a whole, so that only their identity, size and times are compared.
 * @property {'none' | 'inside' | 'with_submodules' | 'elsewhere'} git - Where the repository of the project folder lies. The one of a further worktree or of a submodule lies outside of its folder.
 */

/**
 * A listing of a project at one time.
 *
 * @typedef {object} Inventory
 * @property {Record<string, string>} ordinary - For each file, folder and link what is compared of it.
 * @property {Record<string, {stamp: string, mode: string, sha256: string | null, isSettled: boolean}>} protected - For each protected file or link its identity, size and times, its kind and permissions, the digest of its content or of the place it leads to, and whether its times could be trusted then.
 * @property {Coverage} coverage - How much was seen.
 */

// Compares two lists. A path that is missing on one side counts only when that side would have seen it.
const differences = ([before, after], [seenBefore, seenAfter], isSame) => {
  const [old, now] = [Object.keys(before), Object.keys(after)];
  return {
    added: inOrder(now.filter((path) => !Object.hasOwn(before, path) && seenBefore(path))),
    removed: inOrder(old.filter((path) => !Object.hasOwn(after, path) && seenAfter(path))),
    changed: inOrder(old.filter((path) => Object.hasOwn(after, path) && !isSame(before[path], after[path]))),
  };
};

const isSameContent = (one, two) => (one.sha256 === null || two.sha256 === null ? one.stamp === two.stamp : one.sha256 === two.sha256);
// WHY: the right to be executed is all that a sleeping git hook needs to run.
const isSameProtected = (one, two) => one.mode === two.mode && isSameContent(one, two);

const isEmpty = ({ added, removed, changed }) => added.length + removed.length + changed.length === 0;

const verdictOf = (found, isWhole) => {
  if (!isEmpty(found)) return 'changed';
  return isWhole ? 'unchanged' : 'unknown';
};

/**
 * What two listings say about a project.
 *
 * @typedef {object} Comparison
 * @property {{verdict: 'unchanged' | 'changed' | 'unknown', isWhole: boolean, added: string[], removed: string[], changed: string[]}} ordinary - The ordinary part. `unchanged` needs two listings that saw everything; when only a part was seen, changes in it are named and the rest stays unknown.
 * @property {{verdict: 'unchanged' | 'changed' | 'unknown', isWhole: boolean, added: string[], removed: string[], changed: string[]}} protected - The same for the protected files, compared by their content and permissions.
 */

/**
 * Compares two listings of the same project.
 *
 * @param {Inventory} before - The earlier one.
 * @param {Inventory} after - The later one.
 * @returns {Comparison} What changed, and how far that reaches.
 */
export const compareInventories = (before, after) => {
  const sides = [before, after];
  const compared = (part, isCut, isSame) => {
    const seers = sides.map(({ coverage }) => {
      const isHidden = isHiddenBy(coverage.unreadable);
      return (path) => !isCut(coverage) && !isHidden(path);
    });
    const found = differences(sides.map((side) => side[part]), seers, isSame);
    const isWhole = sides.every(({ coverage }) => !isCut(coverage) && coverage.unreadable.length === 0);
    return { verdict: verdictOf(found, isWhole), isWhole, ...found };
  };
  return {
    ordinary: compared('ordinary', ({ cut }) => cut !== null, (one, two) => one === two),
    protected: compared('protected', ({ cut }) => cut === 'names', isSameProtected),
  };
};

const SHOWN_PLACES = 10;

// WHY: the name of a private folder can be private too. The first folder and a short digest are enough to find the place again.
const shortened = (path) => `${path.split('/')[0]}/… (${textDigest(path).slice(0, 8)})`;

const ABOUT_GIT = Object.freeze({
  none: 'The project folder holds no repository, so nothing is known about its history.',
  inside: 'Of the inner data of git only the settings and hooks are looked at.',
  with_submodules: 'Of the inner data of git only the settings and hooks of the project itself are looked at, and not those of its submodules.',
  elsewhere: 'The repository of the project lies outside of its folder, so its settings and hooks are not looked at.',
});

/**
 * Says in words for people and programs how much of a project a listing has seen.
 *
 * @param {Coverage} coverage - The coverage.
 * @returns {{isWhole: boolean, seen: number, unreadable: {count: number, places: string[]}, cut: string | null, byTimes: number, git: Coverage['git'], unknown: string[]}} The report. `places` holds shortened paths, and `unknown` names every gap in one sentence each.
 */
export const reportOn = ({ seen, unreadable, cut, byTimes, git }) => {
  const gaps = [
    [unreadable.length > 0, `${unreadable.length} places could not be read, so nobody knows what is in them.`],
    [cut === 'entries', 'The project has more entries than are listed, so ordinary files beyond the limit are unknown. Protected files are not affected.'],
    [cut === 'names', 'The project has more names than are looked at, so files beyond the limit are unknown, protected ones as well.'],
  ].filter(([isGap]) => isGap).map(([, sentence]) => sentence);
  const notes = [
    [byTimes > 0, `${byTimes} large protected files are compared by identity, size and times, not by their content.`],
    [true, ABOUT_GIT[git]],
  ].filter(([isNote]) => isNote).map(([, sentence]) => sentence);
  return { isWhole: gaps.length === 0, seen, unreadable: { count: unreadable.length, places: unreadable.slice(0, SHOWN_PLACES).map(shortened) }, cut, byTimes, git, unknown: [...gaps, ...notes] };
};
