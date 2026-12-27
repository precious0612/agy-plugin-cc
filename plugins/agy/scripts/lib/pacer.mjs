// SPDX-License-Identifier: Apache-2.0
/** @file Lets other work of the component go first while something long is done in small pieces. */

import { setImmediate as pause } from 'node:timers/promises';

const LONGEST_PIECE_MS = 20;

/**
 * Starts to watch how long a piece of work takes.
 *
 * @returns {() => Promise<void>} To be awaited between two small pieces. It goes on at once most of the time, and lets everything else run first when the last pause was a while ago.
 */
export const pacer = () => {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < LONGEST_PIECE_MS) return;
    await pause();
    since = performance.now();
  };
};
