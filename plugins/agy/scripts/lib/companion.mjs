// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Dispatches each companion subcommand to the handler module that owns it. */

import process from 'node:process';
import { parseArgv } from './args.mjs';
import * as adversarialReview from './handlers/adversarial-review.mjs';
import * as cancel from './handlers/cancel.mjs';
import { fail, usageError } from './handlers/cli-contract.mjs';
import * as reap from './handlers/reap.mjs';
import * as result from './handlers/result.mjs';
import * as review from './handlers/review.mjs';
import * as setup from './handlers/setup.mjs';
import * as status from './handlers/status.mjs';
import * as taskResumeCandidate from './handlers/task-resume-candidate.mjs';
import * as taskTicket from './handlers/task-ticket.mjs';
import * as task from './handlers/task.mjs';
import * as transfer from './handlers/transfer.mjs';
import * as worker from './handlers/worker.mjs';

/**
 * The handler module of each subcommand. Each module has one owner; this table is the only place that names them all.
 *
 * @type {Readonly<Record<string, import('./handlers/cli-contract.mjs').HandlerModule>>}
 */
export const SUBCOMMANDS = Object.freeze({
  setup,
  review,
  'adversarial-review': adversarialReview,
  task,
  'task-resume-candidate': taskResumeCandidate,
  'task-ticket': taskTicket,
  transfer,
  status,
  result,
  cancel,
  worker,
  reap,
});

const PUBLIC = Object.keys(SUBCOMMANDS).filter((name) => name !== 'worker' && name !== 'reap');

/**
 * Runs one companion call.
 *
 * Exit status 0 means success, a launched job included. Exit status 1 means a usage, validation
 * or environment error, which stderr or the `--json` output types. Under `--inject`, an error that
 * the dispatcher finds prints as text and exits 0.
 *
 * @param {string[]} argv - The arguments after the companion script: the subcommand, then its options.
 * @returns {Promise<number>} The exit status.
 */
export const main = async (argv) => {
  const [subcommand, ...rest] = argv;
  const json = rest.includes('--json');
  const mode = { inject: rest.includes('--inject') };
  const handler = Object.hasOwn(SUBCOMMANDS, subcommand ?? '') ? SUBCOMMANDS[subcommand] : undefined;
  if (!handler) return fail(json, usageError(`Unknown subcommand: ${subcommand ?? '(none)'}. Use ${PUBLIC.join(', ')}.`), mode);
  const parsed = parseArgv(rest, handler.grammar);
  if (!parsed.ok) return fail(json, parsed.error, mode);
  if (parsed.value.positionals.length > 0) return fail(json, usageError(`Unexpected argument: ${parsed.value.positionals[0]}`), mode);
  return handler.run(parsed.value.options, process.env);
};
