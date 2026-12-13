// SPDX-License-Identifier: Apache-2.0
/** @file Fake agy mode that records the PATH of a stream run and then falls through to the default replay. */

/**
 * Records the PATH that the stream run of agy received, so a test can check its folder order.
 *
 * The version probe and the permissions probe are not recorded, because they never run in the terminal sandbox.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The argv, the environment and the helpers of the fake.
 * @returns {undefined} Always undefined, so the default fake answers the call.
 */
export const run = ({ argv, env, helpers }) => {
  if (argv.includes('--input-format')) helpers.record({ kind: 'path', path: env.PATH ?? '' });
  return undefined;
};
