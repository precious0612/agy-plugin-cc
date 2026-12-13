// SPDX-License-Identifier: Apache-2.0
/** @file Fake agy mode that changes its launcher file during one kind of call, as an updater replaces agy between the version probe and a spawn. */

import { statSync, utimesSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// WHY: every other test runs the shared fake, so a change to its file would change the binary identity under them.
const SHARED_FAKE = join(dirname(fileURLToPath(import.meta.url)), '..', 'agy.mjs');

const callOf = (argv, helpers) => {
  if (argv.includes('--version')) return 'version';
  if (helpers.flagValue(argv, '-p') !== undefined && helpers.flagValue(argv, '--output-format') === 'json') return 'permissions';
  return 'other';
};

/**
 * Moves the mtime of the launcher in FAKE_AGY_SWAP_PATH forward by one second during each call of the kind in FAKE_AGY_SWAP_ON, then falls through to the default behaviour.
 *
 * The plugin reads the identity of the launcher before the version probe and compares it after the
 * probe and after the spawn, so the moved mtime stands for a binary that changed in between.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The argv, the environment and the helpers of the fake.
 * @returns {undefined} Always undefined, so the fake continues with its default behaviour.
 * @throws {Error} When FAKE_AGY_SWAP_PATH is missing or names the shared fake.
 */
export const run = ({ argv, env, helpers }) => {
  const path = env.FAKE_AGY_SWAP_PATH;
  if (!path || resolve(path) === resolve(SHARED_FAKE)) throw new Error('fake agy: FAKE_AGY_SWAP_PATH must name a launcher copy, never the shared fake');
  const call = callOf(argv, helpers);
  if (call !== env.FAKE_AGY_SWAP_ON) return undefined;
  const { atime, mtimeMs } = statSync(path);
  utimesSync(path, atime, new Date(mtimeMs + 1000));
  helpers.record({ kind: 'swap', call });
  return undefined;
};
