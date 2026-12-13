// SPDX-License-Identifier: Apache-2.0
/** @file Fake agy mode whose permissions probe reports the overlay's global deny list without the one rule that FAKE_AGY_DROP_RULE names. */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENVELOPE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'agy', '1.5.25', 'permissions-sp06b.json');

/**
 * Answers the prompt-free probe with the recorded envelope and a deny list that lacks one rule; every other call falls through.
 *
 * The overlay without the dropped rule goes to the record folder, so the probe folder stays empty.
 *
 * @param {{argv: string[], env: Record<string, string | undefined>, helpers: object}} context - The argv, the environment and the helpers of the fake.
 * @returns {number | undefined} The exit code of a probe, or undefined for any other call.
 */
export const run = ({ argv, env, helpers }) => {
  const probe = helpers.flagValue(argv, '-p') !== undefined && helpers.flagValue(argv, '--output-format') === 'json';
  if (!probe) return undefined;
  helpers.record({ kind: 'permissions', argv });
  const settingsPath = helpers.flagValue(argv, '--settings');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const deny = (settings.permissions?.deny ?? []).filter((rule) => rule !== env.FAKE_AGY_DROP_RULE);
  const narrowed = join(env.FAKE_AGY_RECORD, 'probe-settings.json');
  writeFileSync(narrowed, JSON.stringify({ ...settings, permissions: { ...settings.permissions, deny } }));
  const rewritten = argv.map((value) => (value === settingsPath ? narrowed : value));
  helpers.answerPermissions(rewritten, JSON.parse(readFileSync(ENVELOPE, 'utf8')));
  return 0;
};
