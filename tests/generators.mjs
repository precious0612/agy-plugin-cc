// SPDX-License-Identifier: Apache-2.0
/** @file Generates reproducible random inputs for the property tests, without a package dependency. */

/**
 * Creates a seeded pseudo-random number generator (mulberry32).
 *
 * @param {number} seed - The seed; one seed always yields one sequence.
 * @returns {() => number} A function that returns the next number in [0, 1).
 */
export const seeded = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * Draws a random string from an alphabet.
 *
 * @param {() => number} random - The generator.
 * @param {string} alphabet - The characters to draw from.
 * @param {number} maxLength - The maximum length.
 * @returns {string} The string.
 */
export const randomString = (random, alphabet, maxLength) => {
  const chars = [...alphabet];
  const length = Math.floor(random() * (maxLength + 1));
  return Array.from({ length }, () => chars[Math.floor(random() * chars.length)]).join('');
};

/**
 * Runs a property over a number of generated cases and names the failing case.
 *
 * @param {number} runs - The count of cases.
 * @param {number} seed - The seed of the generator.
 * @param {(random: () => number, index: number) => void} property - The property; it throws on failure.
 * @returns {void}
 */
export const forAll = (runs, seed, property) => {
  const random = seeded(seed);
  for (let index = 0; index < runs; index += 1) {
    try {
      property(random, index);
    } catch (error) {
      error.message = `case ${index} of seed ${seed}: ${error.message}`;
      throw error;
    }
  }
};
