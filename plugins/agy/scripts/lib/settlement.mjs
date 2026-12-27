// SPDX-License-Identifier: Apache-2.0
/** @file Decides from the checks of a piece of work whether it counts as a success. */

/** @typedef {'PASSED' | 'FAILED' | 'BLOCKED' | 'INCONCLUSIVE' | 'NOT_RUN'} CheckState */

const ENDINGS = Object.freeze(['succeeded', 'failed', 'cancelled']);

/**
 * Decides the state of ended work. A claimed success stands only when every check that it needs has passed.
 *
 * @param {string} ended - How the work ended according to its own report.
 * @param {readonly {id: string, state: CheckState}[]} checks - The checks that ran.
 * @param {readonly string[]} needed - The ids of the checks without which nothing counts as a success.
 * @returns {'succeeded' | 'failed' | 'cancelled' | 'unknown'} The state; `unknown` when evidence is missing.
 */
export const settledState = (ended, checks, needed) => {
  if (!ENDINGS.includes(ended)) return 'unknown';
  if (ended !== 'succeeded') return ended;
  // WHY: two results of one check contradict each other, so the check then proves nothing.
  const states = needed.map((id) => checks.filter((check) => check.id === id).map(({ state }) => state));
  if (states.some((found) => found.includes('FAILED'))) return 'failed';
  return states.every((found) => found.length === 1 && found[0] === 'PASSED') ? 'succeeded' : 'unknown';
};
