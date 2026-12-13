// SPDX-License-Identifier: Apache-2.0
/** @file Writes a raw agy log with an account address and the home folder into the `--log-file` path, then lets the fake replay its scenario. */

import { appendFileSync } from 'node:fs';

/**
 * Writes the log lines that a real agy start writes, then falls through to the default replay.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: {flagValue: (argv: string[], flag: string) => string | undefined}}} context - The fake call.
 * @returns {undefined} Always undefined, so the fake runs its default behaviour.
 */
export const run = ({ argv, env, helpers }) => {
  const logFile = helpers.flagValue(argv, '--log-file');
  if (logFile) {
    appendFileSync(logFile, `I1209 account fixture.person@example.invalid signed in\nI1209 settings ${env.HOME}/.gemini/antigravity-cli/settings.json\n`);
  }
  return undefined;
};
