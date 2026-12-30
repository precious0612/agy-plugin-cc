// SPDX-License-Identifier: Apache-2.0
/** @file Decides which rescue request a launch ticket may freeze and which ticket may launch, without effects. */

import { parseRawArguments } from './args.mjs';
import { inLineage } from './session-links.mjs';

/**
 * The flags of one rescue request: the parsed raw arguments merged with the flags of the `task-ticket` line.
 *
 * The raw arguments come from the args file. The rescue body adds `--resume`, `--fresh`, `--write`
 * and `--read-only` on the `task-ticket` line, outside the args file.
 *
 * @typedef {object} TaskFlags
 * @property {boolean} wait - Whether the request asked to wait for the result.
 * @property {boolean} background - Whether the request asked to return at once.
 * @property {boolean} resume - Whether the request continues the resume candidate's conversation.
 * @property {boolean} fresh - Whether the request starts a new conversation.
 * @property {boolean} write - Whether `--write` is present. It must be on the `task-ticket` line to authorize changes.
 * @property {boolean} readOnly - Whether the request forbids changes, so no later flag can authorize them.
 * @property {string | null} model - The requested model, or null for the agy default.
 * @property {string | null} effort - The requested effort level, or null when the user gave none.
 * @property {string} taskText - The task text after the leading flags, verbatim; empty for a follow-up that only continues.
 */

/**
 * The conversation that a follow-up continues.
 *
 * @typedef {object} FollowUp
 * @property {string} predecessorId - The newest job of the conversation, whatever session owns it.
 * @property {string} conversationId - The agy conversation id.
 * @property {string} cwd - The working folder of the predecessor run, from which agy resumes the conversation.
 * @property {string | null} agyVersion - The agy version of the predecessor run, or null when it was not recorded.
 * @property {boolean | null} write - Whether the predecessor run could change files, or null when it was not recorded. It authorizes nothing; the ticket output only names a difference.
 */

/**
 * The rescue fields of a rescue job's request.
 *
 * Base fields with a rescue meaning: `kind` is always `task`, `write` is true for `task-write`,
 * and `resume` holds the conversation id of a follow-up.
 *
 * @typedef {object} TaskRequestFields
 * @property {'task'} kind - The job kind; status and result show it as rescue.
 * @property {'task-write' | 'task-read-only'} profile - The permission profile of the run.
 * @property {boolean} write - Whether `--write` on the `task-ticket` line authorizes the `task-write` profile.
 * @property {string | null} resume - The conversation id of a follow-up, or null for a fresh conversation.
 * @property {string | null} model - The requested model, or null.
 * @property {string | null} effort - The requested effort level, or null.
 * @property {boolean} wait - The wait choice of the rescue command.
 * @property {TaskFlags} flags - The merged flags of the request.
 * @property {string} rawArguments - The raw rescue arguments as the args file held them.
 * @property {string} ticketId - The id of the launch ticket, which equals the job id.
 * @property {string} mintedAt - The minting time of the ticket, ISO 8601 in UTC.
 * @property {FollowUp | null} followUp - The follow-up target, or null for a fresh conversation.
 * @property {string} taskText - The task text; empty sends the continue prompt.
 * @property {string} cwd - The working folder of agy: the predecessor's folder for a follow-up, else the workspace root.
 */

/**
 * The request of a rescue job, `workspaces/<key>/jobs/<job id>/request.json`: the JobRequest base with the rescue fields.
 *
 * The ticket freezes this record at minting. The launcher writes it unchanged and adds only `jobId`.
 *
 * @typedef {import('./job-control.mjs').JobRequest & TaskRequestFields} TaskRequest
 */

/**
 * A job view that the rescue handlers fold for the candidate selection: the A view plus the working folder of the run.
 *
 * Ticket views carry `source` ticket, the ticket state as `state` and the follow-up target in `followUp`.
 *
 * @typedef {import('./job-control.mjs').JobView & {cwd?: string | null, write?: boolean | null}} RescueView
 */

/**
 * The resume candidate of a session lineage in one workspace.
 *
 * The candidate is the newest terminal rescue job of the lineage with a conversation id. Review,
 * gate and seed jobs never qualify.
 *
 * @typedef {object} ResumeCandidate
 * @property {string} jobId - The newest terminal rescue job of the lineage with a conversation id.
 * @property {string} conversationId - The conversation of that job.
 * @property {string} predecessorId - The newest job of that conversation in the workspace, whatever session owns it.
 * @property {string | null} cwd - The working folder of the predecessor run, or null when its view names none.
 * @property {string | null} agyVersion - The agy version of the predecessor run, or null.
 * @property {boolean | null} write - Whether the predecessor run could change files, or null when its view does not tell.
 * @property {'idle' | 'driven' | 'held' | 'ticketed'} driver - The driver state of the conversation; only idle admits a follow-up.
 */

/**
 * The facts besides the flags that the validation of a rescue request reads.
 *
 * @typedef {object} TaskFacts
 * @property {number} schemaVersion - The record schema version of the store.
 * @property {string | null} sessionId - The lowercased session id of the call, or null when the call has none.
 * @property {boolean} delegated - Whether the call runs inside a delegated agy run.
 * @property {{root: string, key: string}} workspace - The real path and the key of the workspace.
 * @property {boolean} stateRootInside - Whether the workspace root contains the state root.
 * @property {ResumeCandidate | null} candidate - The resume candidate of the lineage, or null.
 * @property {string} ticketId - The drawn ticket id.
 * @property {string} mintedAt - The minting time, ISO 8601 in UTC.
 * @property {string} rawArguments - The raw rescue arguments.
 * @property {boolean} writeOnlyInFile - Whether `--write` is a leading flag in the arguments file and is missing from the `task-ticket` line.
 */

/**
 * Decides whether a job belongs to a session lineage: the job or ticket id, the owning session id and the lineage of the call.
 *
 * @typedef {(jobId: string, ownerId: string | null, lineage: import('./session-links.mjs').Lineage) => boolean} LineageMember
 */

/** The effort levels of agy that a rescue request may name; none and minimal end with a usage error. */
export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/** The lifetime of a launch ticket: it covers a forwarder whose shell call waits for an approval prompt. */
export const TICKET_LIFETIME_MS = 10 * 60 * 1000;

/** The grammar of the raw `/agy:rescue` arguments: the leading flags, then the task text verbatim. */
export const rawGrammar = Object.freeze({
  values: { model: 'plain', effort: 'plain' },
  flags: ['wait', 'background', 'resume', 'fresh', 'write', 'read-only'],
  freeText: true,
});

const LATE_FLAG = new RegExp(String.raw`\s--(${[...rawGrammar.flags, ...Object.keys(rawGrammar.values)].join('|')})(?: [^\s-]\S*)?$`);

/**
 * Finds a rescue flag at the end of the task text, where it counts as text and not as an option.
 *
 * @param {string} taskText - The task text after the leading flags.
 * @returns {string | null} The flag with its dashes, or null.
 */
export const lateFlag = (taskText) => {
  const found = LATE_FLAG.exec(taskText.trimEnd())?.[1];
  return found ? `--${found}` : null;
};

// INVARIANT: only a pending ticket and a consumed ticket without a job folder can still start a driver.
const OUTSTANDING_TICKET_STATES = new Set(['awaiting-launch', 'launching']);

const usage = (message) => ({ type: 'usage_error', message });
const refuse = (error, startReaper = false) => ({ ok: false, error, startReaper });

/**
 * Parses the raw rescue arguments of the args file into flags and task text.
 *
 * @param {string} text - The raw arguments, verbatim.
 * @returns {import('./args.mjs').ParseResult} The parsed TaskFlags, or a usage error.
 */
export const parseTaskArgs = (text) => {
  const parsed = parseRawArguments(text, rawGrammar);
  if (!parsed.ok) return parsed;
  const { options, text: taskText } = parsed.value;
  return {
    ok: true,
    value: Object.freeze({
      wait: options.wait === true,
      background: options.background === true,
      resume: options.resume === true,
      fresh: options.fresh === true,
      write: options.write === true,
      readOnly: options['read-only'] === true,
      model: options.model ?? null,
      effort: options.effort ?? null,
      taskText,
    }),
  };
};

/**
 * Names the first refusal of the call context: a delegated run, no session or a workspace that holds the state root.
 *
 * @param {TaskFacts} facts - The facts of the call.
 * @returns {import('./handlers/cli-contract.mjs').CommandError | null} The refusal, or null.
 */
const contextRefusal = (facts) => {
  if (facts.delegated) return { type: 'delegated_run', message: 'A delegated agy run cannot start another job.' };
  if (!facts.sessionId) return usage('A rescue needs the Claude Code session id. Start it with /agy:rescue in a Claude Code session.');
  if (facts.stateRootInside) {
    return {
      type: 'invalid_state_root',
      message: 'The workspace contains the state folder of the plugin, so a rescue could edit job records. Run the rescue from another folder.',
    };
  }
  return null;
};

/**
 * Names the first refusal of the flags: contradicting choices, an unknown effort level or a missing task.
 *
 * @param {TaskFlags} flags - The merged flags.
 * @returns {import('./handlers/cli-contract.mjs').CommandError | null} The refusal, or null.
 */
const flagRefusal = (flags) => {
  if (flags.wait && flags.background) return usage('Pass --wait or --background, not both.');
  if (flags.resume && flags.fresh) return usage('Pass --resume or --fresh, not both.');
  if (flags.write && flags.readOnly) return usage('Pass --write or --read-only, not both.');
  if (flags.effort !== null && !EFFORT_LEVELS.includes(flags.effort)) return usage(`--effort accepts ${EFFORT_LEVELS.join(', ')}.`);
  if (!flags.resume && flags.taskText.trim() === '') return usage('Give agy a task, or pass --resume to continue the last rescue conversation.');
  return null;
};

const DRIVER_REFUSALS = Object.freeze({
  driven: (candidate) => `The conversation of job ${candidate.predecessorId} has a job that is still active. Wait for it, or start a new conversation with --fresh.`,
  held: (candidate) =>
    `An agy run of job ${candidate.predecessorId} may still drive the conversation, so the plugin starts its cleanup. Try --resume again later, or start a new conversation with --fresh.`,
  ticketed: (candidate) =>
    `A launch ticket for the conversation of job ${candidate.predecessorId} is still pending. Wait for it, or start a new conversation with --fresh.`,
});

/**
 * Resolves the follow-up target of a request, or the refusal of a follow-up that cannot start.
 *
 * @param {TaskFlags} flags - The merged flags.
 * @param {ResumeCandidate | null} candidate - The resume candidate of the lineage.
 * @returns {{followUp: FollowUp | null} | {refusal: import('./handlers/cli-contract.mjs').CommandError, startReaper: boolean}} The target, or the refusal.
 */
const followUpOf = (flags, candidate) => {
  if (!flags.resume) return { followUp: null };
  if (!candidate) return { refusal: usage('No earlier rescue conversation of this session can continue. Run the rescue without --resume.'), startReaper: false };
  if (candidate.driver !== 'idle') return { refusal: usage(DRIVER_REFUSALS[candidate.driver](candidate)), startReaper: candidate.driver === 'held' };
  return {
    followUp: Object.freeze({
      predecessorId: candidate.predecessorId,
      conversationId: candidate.conversationId,
      cwd: candidate.cwd,
      agyVersion: candidate.agyVersion,
      write: candidate.write,
    }),
  };
};

/**
 * Validates a rescue request and builds the request that its ticket freezes.
 *
 * The validation refuses a delegated call, a call without a session id and a workspace that
 * contains the state root. It refuses `--wait` with `--background`, `--resume` with `--fresh`,
 * `--write` with `--read-only`, an effort outside `EFFORT_LEVELS`, a fresh request without task
 * text and `--resume` without an idle candidate. A refusal on a held conversation lease asks the
 * caller to start the reaper. Waiting is the default: only `--background` returns at once. Reading
 * is the default too: only `--write` on the `task-ticket` line authorizes changes, whatever an earlier run of
 * the conversation could do.
 *
 * @param {TaskFlags} flags - The merged flags of the request.
 * @param {TaskFacts} facts - The session, workspace, candidate and ticket facts of the call.
 * @returns {{ok: true, value: TaskRequest} | {ok: false, error: import('./handlers/cli-contract.mjs').CommandError, startReaper: boolean}} The request without `jobId`, or the refusal.
 */
export const validateTaskRequest = (flags, facts) => {
  const refusal = contextRefusal(facts) ?? flagRefusal(flags);
  if (refusal) return refuse(refusal);
  if (facts.writeOnlyInFile) {
    return refuse(usage('The request starts with --write and the ticket line is missing --write. Nothing was started. Write access requires --write on the ticket line, where permission rules can see it. Start the rescue again.'));
  }
  const target = followUpOf(flags, facts.candidate);
  if (target.refusal) return refuse(target.refusal, target.startReaper);
  const { followUp } = target;
  const profile = flags.write ? 'task-write' : 'task-read-only';
  return {
    ok: true,
    value: Object.freeze({
      schemaVersion: facts.schemaVersion,
      kind: 'task',
      sessionId: facts.sessionId,
      workspaceKey: facts.workspace.key,
      workspaceRoot: facts.workspace.root,
      flags: Object.freeze({ ...flags }),
      rawArguments: facts.rawArguments,
      model: flags.model,
      effort: flags.effort,
      write: flags.write,
      resume: followUp?.conversationId ?? null,
      wait: !flags.background,
      profile,
      createdAt: facts.mintedAt,
      ticketId: facts.ticketId,
      mintedAt: facts.mintedAt,
      followUp,
      taskText: flags.taskText,
      cwd: followUp?.cwd ?? facts.workspace.root,
    }),
  };
};

const newestFirst = (left, right) =>
  String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')) || right.id.localeCompare(left.id);

const isTicketView = (view) => view.source === 'ticket';

/**
 * Names the driver state of a conversation from the jobs, leases and tickets that name it.
 *
 * @param {RescueView[]} members - The views that name the conversation.
 * @returns {ResumeCandidate['driver']} The driver state.
 */
const driverOf = (members) => {
  const jobs = members.filter((view) => !isTicketView(view));
  if (jobs.some((view) => !view.terminal || view.conversationLease === 'live')) return 'driven';
  if (jobs.some((view) => view.conversationLease === 'held')) return 'held';
  if (members.some((view) => isTicketView(view) && OUTSTANDING_TICKET_STATES.has(view.state))) return 'ticketed';
  return 'idle';
};

/**
 * Finds the resume candidate of a session lineage among the jobs of one workspace.
 *
 * A job names a conversation through its conversation id, or through the follow-up target of a
 * job that has not reached init yet. The predecessor is the newest job of the conversation, so two
 * follow-ups never branch from one job.
 *
 * @param {RescueView[]} jobs - The job views of the workspace, pending tickets and held conversation leases folded in.
 * @param {import('./session-links.mjs').Lineage} lineage - The session lineage of the call.
 * @param {LineageMember} [member] - The lineage membership rule; the rule of the session links by default.
 * @returns {ResumeCandidate | null} The candidate, or null when no terminal rescue job of the lineage has a conversation id.
 */
export const resumeCandidate = (jobs, lineage, member = inLineage) => {
  const rescueJobs = jobs.filter((view) => view.kind === 'task' && !isTicketView(view));
  const candidate = rescueJobs
    .filter((view) => view.terminal && view.conversationId && member(view.id, view.sessionId, lineage))
    .toSorted(newestFirst)[0];
  if (!candidate) return null;
  const conversationId = candidate.conversationId;
  const members = jobs.filter((view) => view.conversationId === conversationId || view.followUp?.conversationId === conversationId);
  const predecessor = members.filter((view) => !isTicketView(view)).toSorted(newestFirst)[0];
  return Object.freeze({
    jobId: candidate.id,
    conversationId,
    predecessorId: predecessor.id,
    cwd: predecessor.cwd ?? null,
    agyVersion: predecessor.agyVersion ?? null,
    write: predecessor.write ?? null,
    driver: driverOf(members),
  });
};

const unauthorized = (reason, message) => ({ ok: false, reason, error: { type: 'launch_unauthorized', message, reason } });

/**
 * Checks whether a pending ticket may launch for a call: its workspace, its session and its expiry.
 *
 * The ticket's session must be the calling session or a session of its lineage. `now` and
 * `expiresAt` are both ISO 8601 strings in UTC with milliseconds, so their text order is their time order.
 *
 * @param {import('./state-tickets.mjs').Ticket} ticket - The pending ticket.
 * @param {import('./session-links.mjs').Lineage} lineage - The session lineage of the call.
 * @param {string} key - The workspace key of the call.
 * @param {string} now - The time of the call, ISO 8601 in UTC.
 * @param {LineageMember} [member] - The lineage membership rule; the rule of the session links by default.
 * @returns {{ok: true} | {ok: false, reason: 'workspace' | 'session' | 'expired', error: import('./handlers/cli-contract.mjs').CommandError}} The verdict; a refusal carries a `launch_unauthorized` error.
 */
export const checkTicket = (ticket, lineage, key, now, member = inLineage) => {
  if (ticket.workspaceKey !== key) return unauthorized('workspace', 'The launch ticket belongs to another workspace. Start the task with /agy:rescue.');
  if (!member(ticket.jobId, ticket.sessionId, lineage)) {
    return unauthorized('session', 'The launch ticket belongs to another Claude Code session. Start the task with /agy:rescue.');
  }
  if (now >= ticket.expiresAt) return unauthorized('expired', 'The launch ticket expired. Start the task again with /agy:rescue.');
  return { ok: true };
};
