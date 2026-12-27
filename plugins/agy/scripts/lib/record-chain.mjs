// SPDX-License-Identifier: Apache-2.0
/** @file Links records into a chain whose head shows every later change: a missing, added, moved or altered record. */

import { digestOf } from './canonical.mjs';

/** The head of a chain without records. */
export const EMPTY_HEAD = '0'.repeat(64);

/**
 * Computes the head after one more record.
 *
 * @param {string} head - The head so far.
 * @param {object} record - The record, a JSON value.
 * @returns {string} The new head.
 */
export const linked = (head, record) => digestOf({ head, record });

/**
 * Computes the head of a list of records. It proves something only against a head that the writer of the records cannot change.
 *
 * @param {readonly object[]} records - The records in their order.
 * @returns {string} The head.
 */
export const headOf = (records) => Array.from(records).reduce((head, record) => linked(head, record), EMPTY_HEAD);
