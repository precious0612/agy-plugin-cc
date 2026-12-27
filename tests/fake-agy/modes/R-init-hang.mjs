// SPDX-License-Identifier: Apache-2.0
/** @file Fake-agy mode of a run that never writes its init event: it takes the prompt and waits for a signal. */

/**
 * Hangs before the first line of a run.
 *
 * @param {{helpers: object}} context - The fake-agy context.
 * @returns {Promise<number>} The exit code after a signal.
 */
export const run = async ({ helpers }) => {
  helpers.readStdin();
  await new Promise((done) => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
    setInterval(() => {}, 1 << 30);
  });
  return 1;
};
