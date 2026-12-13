// SPDX-License-Identifier: Apache-2.0
/** @file Answers `agy conversations clean <id> --yes` as cleaned, skipped while open, failed or slow, and records each call with its folder and update hold. */

/**
 * Answers a clean call by FAKE_AGY_CLEAN: `cleaned` (the default), `skipped`, `failed` or `slow`.
 *
 * Every other call falls through to the default behaviour of the fake.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: {record: (entry: object) => void, sleep: (ms: number) => Promise<void>}}} context - The fake call.
 * @returns {Promise<number | undefined>} The exit code of a clean call, or undefined for any other call.
 */
export const run = async ({ argv, env, helpers }) => {
  if (argv[0] !== 'conversations' || argv[1] !== 'clean') return undefined;
  helpers.record({ kind: 'clean', argv, cwd: process.cwd(), updateHold: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null });
  const id = argv[2];
  const mode = env.FAKE_AGY_CLEAN ?? 'cleaned';
  if (mode === 'skipped') {
    process.stdout.write(`Skipped conversation ${id}: it is open in another agy process.\n`);
    return 0;
  }
  if (mode === 'failed') {
    process.stderr.write(`error: cannot clean ${id} for fixture.person@example.invalid in ${env.HOME}/.gemini\n`);
    return 1;
  }
  if (mode === 'slow') await helpers.sleep(60_000);
  process.stdout.write(`Deleted conversation ${id}.\n`);
  return 0;
};
