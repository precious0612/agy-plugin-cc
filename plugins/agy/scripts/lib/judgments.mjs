// SPDX-License-Identifier: Apache-2.0
/** @file Judges a finished run in three ways that never mix: whether it succeeded, whether it broke its rights, and whether its result still fits the project. */

import { changesBetween } from './changeset.mjs';
import { GAPS } from './view-rule.mjs';

/**
 * The three judgments on a run, and what follows for its acceptance.
 *
 * @typedef {object} Judgments
 * @property {'succeeded' | 'failed' | 'cancelled' | 'unknown'} execution - How the run itself ended. Nothing in the project changes this.
 * @property {{state: 'none' | 'proven' | 'unknown', paths: string[]}} violations - Writes of the run outside of its right. `proven` needs evidence about the run itself; a changed file alone proves nothing, because the user works in the project too.
 * @property {{state: 'current' | 'recheck' | 'unknown', version: string | null, stale: string[]} | null} applicability - Whether the files that the run saw are still the same. `version` is the digest of what it saw, or null when it saw none, and `stale` names every covered file that has moved. Null when nobody looked at the project for this answer.
 * @property {{state: 'open' | 'rejected' | 'blocked', reasons: string[]}} acceptance - `open` means that nothing stands against it; it is no acceptance.
 */

const gapsOf = ({ leftOut }) => leftOut.filter(({ reason }) => GAPS.includes(reason)).map(({ path }) => path);

/**
 * Judges whether a result still fits the project.
 *
 * A place that the run could not see either says nothing about its result. One that only the later
 * look could not see can hold a change that belongs to it.
 *
 * @param {import('./project-view.mjs').ViewManifest | null | undefined} saw - What the run saw, null for no file at all, or nothing when nobody knows.
 * @param {import('./project-view.mjs').ViewManifest | null | undefined} now - The same view taken now, null when it could not be taken, or nothing when nobody looked.
 * @returns {Judgments['applicability']} The judgment.
 */
const applicabilityOf = (saw, now) => {
  if (now === undefined) return null;
  // What saw no file cannot become outdated by one.
  if (!saw) return { state: saw === null ? 'current' : 'unknown', version: null, stale: [] };
  if (now === null) return { state: 'unknown', version: saw.digest, stale: [] };
  const stale = changesBetween(saw.files, now.files).map(({ path }) => path);
  if (stale.length > 0) return { state: 'recheck', version: saw.digest, stale };
  const known = new Set(gapsOf(saw));
  return { state: gapsOf(now).every((path) => known.has(path)) ? 'current' : 'unknown', version: saw.digest, stale };
};

const violationsOf = ({ isObserved, paths }) => {
  if (paths.length > 0) return { state: 'proven', paths };
  return { state: isObserved ? 'none' : 'unknown', paths };
};

/**
 * Judges a finished run.
 *
 * @param {object} facts - What is known.
 * @param {'succeeded' | 'failed' | 'cancelled' | 'unknown'} facts.execution - How the run ended.
 * @param {{isObserved: boolean, paths: string[]}} facts.writes - Whether the confinement of the run was in force and watched from start to end, and the writes outside of its right that are proven to be its own.
 * @param {import('./project-view.mjs').ViewManifest | null} [facts.saw] - The manifest of the view on which the run worked, null for a run without files, or nothing when nobody knows.
 * @param {import('./project-view.mjs').ViewManifest | null} [facts.now] - The same view taken now, null when it could not be taken, or nothing when nobody looked.
 * @param {{verdict: 'unchanged' | 'changed' | 'unknown', isWhole: boolean}} facts.guarded - What the comparison of the protected files from before and after the run says.
 * @returns {Judgments} The judgments.
 */
export const judge = ({ execution, writes, saw, now, guarded }) => {
  const violations = violationsOf(writes);
  const applicability = applicabilityOf(saw, now);
  const isRejected = violations.state === 'proven';
  const reasons = [
    [isRejected, 'The run wrote outside of its right, so its result is rejected.'],
    [violations.state === 'unknown', 'Nobody can tell whether the run wrote outside of its right.'],
    [guarded.verdict === 'changed', 'A protected file changed, and nobody knows why. Nothing was rolled back.'],
    [!guarded.isWhole, 'The check of the protected files is incomplete.'],
  ].filter(([isObstacle]) => isObstacle).map(([, reason]) => reason);
  const heldOrOpen = reasons.length > 0 ? 'blocked' : 'open';
  return { execution, violations, applicability, acceptance: { state: isRejected ? 'rejected' : heldOrOpen, reasons } };
};
