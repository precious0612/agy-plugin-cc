// SPDX-License-Identifier: Apache-2.0
/** @file Handles the internal `reap` subcommand, which runs the reaper of one workspace. */

import { PLUGIN_ROOT } from '../assets.mjs';
import { sandboxSignals } from '../context.mjs';
import { reapWorkspace } from '../reaper.mjs';
import { isWorkspaceKey } from '../state-live.mjs';
import { checkStateRootArgument, isJobId, openRoot, probeWritable } from '../state.mjs';
import { fail, usageError } from './cli-contract.mjs';

/** The argv grammar of `reap`. */
export const grammar = Object.freeze({ values: { 'state-root': 'path', workspace: 'plain', job: 'plain' } });

/**
 * Tells whether the environment names the Claude Code sandbox, from the sandbox name signals of the setup package.
 *
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {boolean} True when a sandbox name signal holds.
 */
const namesSandbox = (env) => Object.values(sandboxSignals(env)).some(Boolean);

const SANDBOX_RETRY = Object.freeze({
  type: 'sandbox_retry',
  message: 'sandbox_retry: the reaper must run outside the Claude Code sandbox, because a sandboxed reaper may fail to signal. Run the same line once more with the sandbox disabled.',
});

/**
 * Runs `reap`: takes the reaper lease of the workspace and stops the runs of dead and wedged workers after the identity checks.
 *
 * Inside the sandbox the call stops with `sandbox_retry` before any write or signal: a sandbox name
 * signal, or a state root that refuses the write probe, ends it first.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {{sandboxed?: (env: Record<string, string | undefined>) => boolean}} [checks] - The placement check; the sandbox name signals when absent.
 * @returns {Promise<number>} The exit status.
 */
export const run = async (options, env, { sandboxed = namesSandbox } = {}) => {
  if (!options['state-root'] || !options.workspace) return fail(false, usageError('reap needs --state-root and --workspace.'));
  if (!isWorkspaceKey(options.workspace)) return fail(false, usageError('The --workspace value is not a workspace key.'));
  if (options.job !== undefined && !isJobId(options.job)) return fail(false, usageError('The --job value is not a job id.'));
  const checked = checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  if (!checked.ok) return fail(false, checked.error);
  if (sandboxed(env)) return fail(false, SANDBOX_RETRY);
  const opened = openRoot(options['state-root'], { create: false });
  if (!opened.ok) return fail(false, opened.error);
  const probed = probeWritable(opened.root);
  if (!probed.ok) return fail(false, probed.error);
  return reapWorkspace(opened.root, options.workspace, options.job ?? null);
};
