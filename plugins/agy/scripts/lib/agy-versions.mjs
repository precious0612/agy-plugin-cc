// SPDX-License-Identifier: Apache-2.0
/** @file Compares versions of agy, without effects. */

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const partsOf = (version) => {
  const match = SEMVER.exec(version ?? '');
  return match ? match.slice(1).map(Number) : null;
};

/**
 * Orders two bare semantic versions.
 *
 * @param {string} left - The first version.
 * @param {string} right - The second version.
 * @returns {number} A negative number, zero or a positive number when left lies below, at or above right.
 */
export const compareVersions = (left, right) => {
  const [a, b] = [partsOf(left), partsOf(right)];
  const at = a.findIndex((part, index) => part !== b[index]);
  return at === -1 ? 0 : a[at] - b[at];
};

/**
 * Tells whether a text is one bare semantic version.
 *
 * @param {string} version - The text.
 * @returns {boolean} True for `<major>.<minor>.<patch>` with decimal parts.
 */
export const isVersion = (version) => partsOf(version) !== null;
