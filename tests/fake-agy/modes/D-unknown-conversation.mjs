// SPDX-License-Identifier: Apache-2.0
/** @file Fake agy mode that exits before init when `--conversation` names a conversation that the fake does not know. */

/**
 * Ends the run before init with the stderr text and the exit code of the selected scenario when the conversation is unknown.
 *
 * FAKE_AGY_KNOWN_CONVERSATIONS lists the known ids, comma-separated. A run without `--conversation`
 * or with a known id falls through to the default replay.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The fake-agy context.
 * @returns {Promise<number | undefined>} The exit code, or undefined to fall through.
 */
export const run = async ({ argv, env, helpers }) => {
  const requested = helpers.flagValue(argv, '--conversation');
  if (requested === undefined || argv.includes('--version')) return undefined;
  const known = (env.FAKE_AGY_KNOWN_CONVERSATIONS ?? '').split(',').filter(Boolean);
  if (known.includes(requested)) return undefined;
  const scenario = helpers.loadScenario();
  helpers.record({ kind: 'unknown_conversation', argv, cwd: process.cwd() });
  process.stderr.write(helpers.fill(scenario.stderr ?? '', { cwd: process.cwd(), conversationId: requested }));
  return scenario.exit ?? 1;
};
