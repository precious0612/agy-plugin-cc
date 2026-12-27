// SPDX-License-Identifier: Apache-2.0
/** @file Gives equal JSON content one text and one digest, so records can be bound to what they describe. */

import { createHash } from 'node:crypto';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Serializes a value with sorted object keys, so equal content always yields equal text.
 *
 * @param {unknown} value - A JSON value.
 * @returns {string} The canonical JSON text.
 * @throws {TypeError} When a number is not finite, because JSON would write it like a missing value.
 */
export const canonicalJson = (value) => {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('A number that is not finite has no JSON text.');
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort((one, two) => (one < two ? -1 : 1))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
};

/**
 * Computes the SHA-256 digest of a text in UTF-8.
 *
 * @param {string} text - The text; every byte counts, line endings and outer blanks included.
 * @returns {string} The hex digest.
 */
export const textDigest = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Computes the digest of a JSON value; the order of object keys does not matter.
 *
 * @param {unknown} value - A JSON value.
 * @returns {string} The hex digest of its canonical text.
 */
export const digestOf = (value) => textDigest(canonicalJson(value));
