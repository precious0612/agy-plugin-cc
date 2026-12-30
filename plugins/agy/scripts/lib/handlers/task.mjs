// SPDX-License-Identifier: Apache-2.0
/** @file Handles the `task` subcommand: consumes one launch ticket of the session lineage and launches its frozen request. */

import { readPromptTemplate } from '../assets.mjs';
import { detect } from '../context.mjs';
import { checkReference } from '../job-control.mjs';
import { CONTINUE_PROMPT_ASSET, TASK_PROMPT_ASSETS } from '../kind-task.mjs';
import { launch, takeFirstRunNotice } from '../launch.mjs';
import { renderLaunch } from '../render-task.mjs';
import { consumeTicket, readTicket } from '../state-tickets.mjs';
import { checkTicket } from '../task-request.mjs';
import { workspaceKey } from '../workspace.mjs';
import { gateLaunch } from '../launch-gate.mjs';
import { COMMON_VALUES, COMPANION_ENTRY, fail, reportLaunch, sessionOf } from './cli-contract.mjs';
import { CANDIDATE_PORTS, lineageOf } from './task-resume-candidate.mjs';

/**
 * The functions of other modules that `task` calls, so a test can replace them.
 *
 * @typedef {import('./task-resume-candidate.mjs').CandidatePorts & {
 *   detect: (env: Record<string, string | undefined>) => import('../context.mjs').ExecutionContext,
 *   gate: typeof import('../launch-gate.mjs').gateLaunch,
 *   checkReference: (reference: string) => import('./cli-contract.mjs').CommandError | null,
 *   launch: (request: import('../launch.mjs').LaunchRequest, ticket: import('../state-tickets.mjs').Ticket) => import('../launch.mjs').LaunchResult,
 *   takeFirstRunNotice: typeof import('../launch.mjs').takeFirstRunNotice,
 *   readPromptTemplate: (name: string) => string
 * }} TaskPorts
 */

/** The ports of `task` in a real call. */
export const TASK_PORTS = Object.freeze({ ...CANDIDATE_PORTS, detect, gate: gateLaunch, checkReference, launch, takeFirstRunNotice, readPromptTemplate });

/** The argv grammar of `task`: the ticket and the plumbing flags only, so any request flag ends the call with `usage_error`. */
export const grammar = Object.freeze({
  values: { 'state-root': COMMON_VALUES['state-root'], session: COMMON_VALUES.session, ticket: 'plain' },
  flags: ['json'],
});

const unauthorized = (reason, message) => ({ type: 'launch_unauthorized', message, reason });

const REFUSALS = Object.freeze({
  noTicket: unauthorized('missing', 'A rescue job starts only with a launch ticket from /agy:rescue or the agy-rescue subagent.'),
  missing: unauthorized('missing', 'No launch ticket with this id exists in this workspace. Start the task with /agy:rescue.'),
  revoked: unauthorized('revoked', 'The launch ticket was cancelled. Start the task again with /agy:rescue.'),
  used: { type: 'ticket_used', message: 'The launch ticket already started its job, and nothing was started again. Check that job with /agy:status and the id of the ticket.' },
});

/**
 * Names the refusal of a ticket name that is not pending.
 *
 * @param {'consumed' | 'used' | 'revoked' | 'missing'} found - The name that exists instead of the pending one.
 * @returns {import('./cli-contract.mjs').CommandError} The refusal.
 */
const refusalOf = (found) => {
  if (found === 'consumed' || found === 'used') return REFUSALS.used;
  return found === 'revoked' ? REFUSALS.revoked : REFUSALS.missing;
};

/**
 * Creates the entry of `task` over a set of ports.
 *
 * @param {TaskPorts} ports - The ports of the call.
 * @returns {(options: Record<string, string | boolean>, env: Record<string, string | undefined>) => Promise<number>} The entry.
 */
export const runWith = (ports) => async (options, env) => {
  const json = Boolean(options.json);
  if (options.ticket === undefined) return fail(json, REFUSALS.noTicket);
  const malformed = ports.checkReference(options.ticket);
  if (malformed) return fail(json, malformed);
  if (ports.detect(env).hostKind === 'delegated') return fail(json, { type: 'delegated_run', message: 'A delegated agy run cannot start another job.' });
  const gate = await ports.gate('task', options, env, { cwd: ports.cwd() });
  if (!gate.verdict.ok) return fail(json, gate.verdict.error);
  const opened = { root: gate.root };
  const workspace = workspaceKey(ports.cwd());
  const found = readTicket(opened.root, workspace.key, options.ticket);
  if (found.state !== 'pending') return fail(json, refusalOf(found.state));
  const checked = checkTicket(found.ticket, lineageOf(opened.root, sessionOf(options.session, env), ports), workspace.key, ports.now(), ports.inLineage);
  if (!checked.ok) return fail(json, checked.error);
  const consumed = consumeTicket(opened.root, workspace.key, options.ticket);
  if (!consumed.ok) return fail(json, refusalOf(consumed.reason));
  const { ticket } = consumed;
  const launched = ports.launch(
    {
      stateRoot: opened.root,
      workspace: { root: ticket.request.workspaceRoot, key: ticket.workspaceKey },
      request: { ...ticket.request, placement: gate.verdict.placement },
      assets: [
        { name: CONTINUE_PROMPT_ASSET, content: ports.readPromptTemplate('task-continue') },
        ...TASK_PROMPT_ASSETS[ticket.request.profile].map((name) => ({ name: `${name}.md`, content: ports.readPromptTemplate(name) })),
      ],
      companionPath: COMPANION_ENTRY,
    },
    ticket,
  );
  const recorded = launched.recorded ?? null;
  return reportLaunch(
    json,
    { ok: true, job: { id: launched.jobId, state: recorded?.state ?? 'queued', failureClass: recorded?.failureClass ?? null } },
    renderLaunch({ jobId: launched.jobId, recorded }),
    recorded ? null : opened.root,
    ports.takeFirstRunNotice,
  );
};

/**
 * Runs `task`: checks the ticket, consumes it, launches the job and prints its id.
 *
 * Without `--ticket` the call ends with `launch_unauthorized` before any write, and the message
 * names both start paths, `/agy:rescue` and the agy-rescue subagent. A reference outside lowercase
 * letters, digits and hyphens ends with `usage_error` before any file access. A ticket of another
 * workspace, outside the calling session's lineage, past its expiry, revoked or missing ends with
 * `launch_unauthorized` and its reason. A consumed ticket ends with `ticket_used`. The launch
 * keeps the ticket id as the job id. When the job folder already exists, no worker starts and the
 * output names the state that the folder records. `task` never waits.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call; CLAUDE_CODE_SESSION_ID names the session when `--session` is absent.
 * @returns {Promise<number>} The exit status.
 */
export const run = runWith(TASK_PORTS);
