// SPDX-License-Identifier: Apache-2.0
/** @file Handles the internal `worker` subcommand, which owns one job until its terminal state. */

import { PLUGIN_ROOT } from '../assets.mjs';
import { checkStateRootArgument } from '../state.mjs';
import { runWorker } from '../worker.mjs';
import { fail, usageError } from './cli-contract.mjs';

/** The argv grammar of `worker`. */
export const grammar = Object.freeze({ values: { 'state-root': 'path', job: 'plain' } });

/**
 * Runs `worker` for one job.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @returns {number | Promise<number>} The exit status.
 */
export const run = (options) => {
  if (!options['state-root'] || !options.job) return fail(false, usageError('worker needs --state-root and --job.'));
  const checked = checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  if (!checked.ok) return fail(false, checked.error);
  return runWorker({ stateRoot: options['state-root'], jobId: options.job });
};
