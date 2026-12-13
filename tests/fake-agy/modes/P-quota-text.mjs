// SPDX-License-Identifier: Apache-2.0
/** @file Answers the setup probes of the fake agy as P-probes does, with a quota view text that the test chooses. */

import { run as answerProbe } from './P-probes.mjs';

/**
 * Prints FAKE_AGY_USAGE_TEXT for `usage --json`; every other call goes to the P-probes answers.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The call.
 * @returns {Promise<number | undefined>} The exit code, or undefined to fall through to the default fake.
 */
export const run = async (context) => {
  if (context.argv[0] !== 'usage' || context.env.FAKE_AGY_USAGE_TEXT === undefined) return answerProbe(context);
  context.helpers.record({ kind: 'usage', argv: context.argv, cwd: process.cwd() });
  process.stdout.write(context.env.FAKE_AGY_USAGE_TEXT);
  return 0;
};
