// SPDX-License-Identifier: Apache-2.0
/** @file Handles the `adversarial-review` subcommand: a review with focus text from the arguments file, on the review path. */

import { unlinkSync } from 'node:fs';
import { detect } from '../context.mjs';
import { COMMON_VALUES, fail, pruneInbox, readArguments } from './cli-contract.mjs';
import { parseReviewCall, runReviewCall } from './review.mjs';

/** The argv grammar of `adversarial-review`. */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['estimate', 'wait', 'background', 'json'] });

/**
 * Runs `adversarial-review`: prints the estimate, or launches the review job with focus text and waits one slice when asked.
 *
 * The estimate leaves the arguments file in place. A launch copies its text into `request.json`
 * and then removes the file; a refused file stays untouched.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {Promise<number>} The exit status.
 */
export const run = async (options, env) => {
  const json = Boolean(options.json);
  if (detect(env).hostKind === 'delegated') return fail(json, { type: 'delegated_run', message: 'A delegated agy run cannot start another job.' });
  const raw = readArguments(options, env);
  if (!raw.ok) return fail(json, raw.error);
  const parsed = parseReviewCall(options, raw.text, 'adversarial-review');
  if (!parsed.ok) return fail(json, parsed.error);
  const consume = () => {
    pruneInbox(options['state-root'], Date.now());
    if (raw.path) unlinkSync(raw.path);
  };
  return runReviewCall({ ...parsed.call, consume }, options, env);
};
