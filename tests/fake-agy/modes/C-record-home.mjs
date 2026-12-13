// SPDX-License-Identifier: Apache-2.0
/** @file Records the HOME that each fake agy invocation receives, then falls through to the default behaviour. */

/**
 * Appends the HOME and the argv of this invocation to the call records.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: {record: (entry: object) => void}}} context - The invocation.
 * @returns {undefined} Always undefined, so the fake continues with its default behaviour.
 */
export const run = ({ argv, env, helpers }) => {
  helpers.record({ kind: 'home', argv, home: env.HOME ?? env.USERPROFILE ?? null });
  return undefined;
};
