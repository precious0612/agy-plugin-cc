// SPDX-License-Identifier: Apache-2.0
/** @file Handles the `task-ticket` subcommand: validates a rescue request from the arguments file and writes its launch ticket. */

import { PLUGIN_ROOT } from '../assets.mjs';
import { detect } from '../context.mjs';
import { resolveStepPath } from '../kind-task.mjs';
import { startReaper } from '../reaper.mjs';
import { renderTicket } from '../render-task.mjs';
import * as store from '../state.mjs';
import { createTicket } from '../state-tickets.mjs';
import { TICKET_LIFETIME_MS, parseTaskArgs, validateTaskRequest } from '../task-request.mjs';
import { workspaceKey } from '../workspace.mjs';
import { gateLaunch } from '../launch-gate.mjs';
import { COMMON_VALUES, fail, openForRead, rawArgumentsOf, report, sessionOf } from './cli-contract.mjs';
import { CANDIDATE_PORTS, findCandidate } from './task-resume-candidate.mjs';

/**
 * The functions of other modules that `task-ticket` calls, so a test can replace them.
 *
 * @typedef {import('./task-resume-candidate.mjs').CandidatePorts & {
 *   detect: (env: Record<string, string | undefined>) => import('../context.mjs').ExecutionContext,
 *   gate: typeof import('../launch-gate.mjs').gateLaunch,
 *   newJobId: (kind: string) => string,
 *   startReaper: (stateRoot: string, workspaceKey: string, jobId: string | null) => {started: boolean, requested: boolean}
 * }} TicketPorts
 */

/** The ports of `task-ticket` in a real call. */
export const TICKET_PORTS = Object.freeze({
  ...CANDIDATE_PORTS,
  detect,
  gate: gateLaunch,
  newJobId: (kind) => store.newJobId(kind),
  startReaper,
});

// WHY: an id collision is rare, so a few draws suffice before the call gives up.
const ID_DRAWS = 8;

/** The argv grammar of `task-ticket`: free text arrives only through `--args-file`. */
export const grammar = Object.freeze({
  values: { 'state-root': COMMON_VALUES['state-root'], session: COMMON_VALUES.session, 'args-file': COMMON_VALUES['args-file'] },
  flags: ['resume', 'fresh', 'write', 'read-only', 'json'],
});

const expiryOf = (mintedAt) => new Date(Date.parse(mintedAt) + TICKET_LIFETIME_MS).toISOString();

/**
 * Merges the flags of the args file with the flags of the `task-ticket` line.
 *
 * @param {import('../task-request.mjs').TaskFlags} raw - The flags of the args file.
 * @param {Record<string, string | boolean>} options - The argv options of the line.
 * @returns {import('../task-request.mjs').TaskFlags} The merged flags.
 */
const mergeFlags = (raw, options) =>
  Object.freeze({
    ...raw,
    resume: raw.resume || options.resume === true,
    fresh: raw.fresh || options.fresh === true,
    write: raw.write || options.write === true,
    readOnly: raw.readOnly || options['read-only'] === true,
  });

/**
 * Builds the ticket of a validated request.
 *
 * @param {import('../task-request.mjs').TaskRequest} request - The validated request.
 * @returns {import('../state-tickets.mjs').Ticket} The ticket.
 */
const ticketOf = (request) =>
  Object.freeze({
    schemaVersion: store.SCHEMA_VERSION,
    jobId: request.ticketId,
    sessionId: request.sessionId,
    workspaceKey: request.workspaceKey,
    mintedAt: request.mintedAt,
    expiresAt: expiryOf(request.mintedAt),
    request,
    followUp: request.followUp,
  });

const ticketPayload = (ticket) => ({
  ok: true,
  ticket: {
    jobId: ticket.jobId,
    profile: ticket.request.profile,
    followUp: ticket.followUp ? { predecessorId: ticket.followUp.predecessorId } : null,
    wait: ticket.request.wait,
    expiresAt: ticket.expiresAt,
  },
});

/**
 * Creates the entry of `task-ticket` over a set of ports.
 *
 * @param {TicketPorts} ports - The ports of the call.
 * @returns {(options: Record<string, string | boolean>, env: Record<string, string | undefined>) => Promise<number>} The entry.
 */
export const runWith = (ports) => async (options, env) => {
  const json = Boolean(options.json);
  // WHY: the gate refuses before the arguments file is consumed, so a refused call leaves the request in place.
  const gate = await ports.gate('task-ticket', options, env, { cwd: ports.cwd() });
  if (!gate.verdict.ok) return fail(json, gate.verdict.error);
  const raw = rawArgumentsOf(options, env);
  if (raw.error) return fail(json, raw.error);
  const parsed = parseTaskArgs(raw.text);
  if (!parsed.ok) return fail(json, parsed.error);
  const writeOnlyInFile = parsed.value.write && options.write !== true;
  const flags = mergeFlags(parsed.value, options);
  const argument = store.checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  if (!argument.ok) return fail(json, argument.error);
  const sessionId = sessionOf(options.session, env);
  const workspace = workspaceKey(ports.cwd());
  const readable = flags.resume ? openForRead(options) : null;
  const base = {
    schemaVersion: store.SCHEMA_VERSION,
    sessionId,
    delegated: ports.detect(env).hostKind === 'delegated',
    workspace,
    stateRootInside: !resolveStepPath(options['state-root'], workspace.root, workspace.root).outside,
    candidate: readable?.ok ? findCandidate(readable.root, workspace, sessionId, ports) : null,
    rawArguments: raw.text,
    writeOnlyInFile,
  };
  // INVARIANT: a draw changes only the ticket id and the minting time, so every draw of one call validates alike.
  const draw = () => validateTaskRequest(flags, { ...base, ticketId: ports.newJobId('task'), mintedAt: ports.now() });
  const first = draw();
  if (!first.ok) {
    if (first.startReaper) ports.startReaper(readable.root, workspace.key, null);
    return fail(json, first.error);
  }
  const opened = { root: gate.root };
  const mint = (verdict, drawsLeft) => {
    const ticket = ticketOf(verdict.value);
    if (createTicket(opened.root, ticket).ok) return ticket;
    if (drawsLeft <= 1) throw new Error(`No free rescue job id after ${ID_DRAWS} draws.`);
    return mint(draw(), drawsLeft - 1);
  };
  const ticket = mint(first, ID_DRAWS);
  return report(json, ticketPayload(ticket), renderTicket(ticket));
};

/**
 * Runs `task-ticket`: checks the arguments file, resolves the follow-up, writes the ticket, removes the file and prints the job id.
 *
 * The call refuses inside a delegated run, without a session id and in a workspace whose root
 * contains the state root, all before any write to the state root. It draws the id
 * `task-<time>-<random>` again while a ticket or a job folder of that id exists. A follow-up names
 * the newest job of the candidate's conversation. A refused follow-up whose conversation lease is
 * held starts the reaper of the workspace.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {Promise<number>} The exit status.
 */
export const run = runWith(TICKET_PORTS);
