// SPDX-License-Identifier: Apache-2.0
/** @file Fake agy mode that records the PATH and the update hold of every invocation and then falls through to the default behaviour. */

/**
 * Records the environment facts of one invocation that the launch rules set, then leaves the answer to the default fake.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The fake-agy context.
 * @returns {Promise<undefined>} Always undefined, so the default behaviour answers the call.
 */
export const run = async ({ argv, env, helpers }) => {
  const hostData = ['CLAUDE_PLUGIN_DATA', 'PLUGIN_DATA'].filter((name) => Object.hasOwn(env, name));
  helpers.record({ kind: 'env', argv, path: env.PATH ?? null, hold: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null, hostData });
  return undefined;
};
