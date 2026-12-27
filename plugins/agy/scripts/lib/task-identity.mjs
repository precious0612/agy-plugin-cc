// SPDX-License-Identifier: Apache-2.0
/** @file Checks the task id that a caller chose and derives the local key under which the task is kept. An id identifies; it grants nothing. */

import { digestOf } from './canonical.mjs';
import { refuse } from './refusal.mjs';

const TASK_ID = /^[A-Za-z0-9_-](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/;

/**
 * Checks the task id of a caller.
 *
 * Accepted are 1 to 128 ASCII letters, digits, dots, dashes and underscores, without a dot at
 * either end and without two dots in a row. So no id can name a path, and no two ids look alike.
 *
 * @param {unknown} value - The id as the caller sent it.
 * @returns {{ok: true, id: string} | import('./refusal.mjs').Refusal} The unchanged id, or the refusal.
 */
export const parseTaskId = (value) =>
  typeof value === 'string' && TASK_ID.test(value) && !value.includes('..')
    ? { ok: true, id: value }
    : refuse('invalid_request', 'The task id may hold 1 to 128 ASCII letters, digits, single dots, dashes and underscores, with no dot at either end.');

/**
 * Derives the local key of a task. Tasks of different callers or installations never share one, even with equal ids.
 *
 * @param {{instance: string, caller: string, id: string}} task - The binding of the installation, the caller and the checked id.
 * @returns {string} The key, which is safe as a folder name; ids that differ only in letter case share it.
 */
export const taskKey = ({ instance, caller, id }) => digestOf({ instance, caller, id: id.toLowerCase() });

/**
 * Tells whether an id is another spelling of a recorded one, which would silently join two tasks.
 *
 * @param {string} recorded - The id with which the task was opened.
 * @param {string} id - The id of the new call.
 * @returns {boolean} True when both share a key but are not the same text.
 */
export const spellingConflict = (recorded, id) => recorded !== id && recorded.toLowerCase() === id.toLowerCase();
