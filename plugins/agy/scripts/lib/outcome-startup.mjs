// SPDX-License-Identifier: Apache-2.0
/** @file Answers the startup and billing slots that refine rules 1, 2, 3, 7, 8, 10 and 12, without effects. */

import { validate } from './schema-check.mjs';

/** Whether the outcome dispatcher applies the slots of this module; the owning package sets it once the slots are implemented. */
export const ACTIVE = true;

/**
 * The facts of a ClassifyInput that the startup and billing slots read.
 *
 * Every other field of the input stays unread here. Stderr matches rank above agy-log matches, and
 * log matches only choose among failure classes.
 *
 * @typedef {object} StartupSlotFacts
 * @property {{failureClass: string, reason?: string, message?: string} | undefined} preparation - `jobFacts.preparation`: the reason `agy_unavailable` decides the slot of rule 1.
 * @property {import('./agy-signatures.mjs').StartupFacts | undefined} startup - `jobFacts.startup`: the startup signatures of stderr and the agy log.
 * @property {import('./agy-signatures.mjs').BillingFacts | undefined} billing - `jobFacts.billing`: the billing signatures of AGY_ERROR and stderr.
 * @property {{promptSent: boolean, milestone: 'spawn' | 'init' | 'user_event' | 'first_step'} | undefined} startupStop - `supervisionFacts.startupStop`: the stop at the startup bound, when one ran.
 * @property {import('./readiness.mjs').Placement | undefined} placement - The placement that `request.json` records.
 * @property {import('./agy-events.mjs').RunFacts | null} runFacts - The exit, the status, AGY_ERROR and the stderr tail of the run.
 */

/** The rule slots that this module answers, as the rule tables of `outcome.mjs` name them. */
export const SLOTS = Object.freeze(['1:agy_unavailable', '2:startup', '3:startup', '7:startup', '7:startup_timeout', '8:billing', '10:billing', '12:billing']);

const START_CLASSES = Object.freeze(['sandbox_blocked', 'auth_required', 'network_error']);
const AFTER_PROMPT_CLASSES = Object.freeze(['auth_required', 'network_error']);
const PAYMENT_CLASSES = Object.freeze(['quota_exhausted', 'credit_exhausted']);

/**
 * Reads the facts of a ClassifyInput that the startup and billing slots use.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {StartupSlotFacts} The slot facts.
 */
export const slotFacts = (input) => ({
  preparation: input.jobFacts?.preparation,
  startup: input.jobFacts?.startup,
  billing: input.jobFacts?.billing,
  startupStop: input.supervisionFacts?.startupStop,
  placement: input.request?.placement,
  runFacts: input.runFacts ?? null,
});

const evidence = (facts, classes) => {
  if (classes.includes('sandbox_blocked') && facts.placement?.kind === 'in_sandbox') return { failureClass: 'sandbox_blocked', detail: 'in_sandbox', source: 'placement' };
  return (facts.startup?.matches ?? []).find((match) => classes.includes(match.failureClass)) ?? null;
};

const failedExit = (run) => Boolean(run.exit?.spawnError) || (Number.isInteger(run.exit?.code) && run.exit.code !== 0);

// WHY: a kind without the init check writes its prompt at the spawn, so only a run without init and result counts as ended before it.
const endedBeforePrompt = (run) => run.promptSent === false || (run.promptSent === undefined && !run.init && run.resultStatus === null);

const failedEndSignal = (run) => failedExit(run) || Boolean(run.agyError) || run.resultStatus !== 'success' || run.finishedReason === 'error';

const responseEmpty = (run) => !String(run.responseText ?? run.response ?? '').trim();

const outputFailsSchema = (input) => {
  const run = input.runFacts;
  const schema = input.expectation?.schema;
  if (!schema) return responseEmpty(run);
  return run.structuredOutput === null || run.structuredOutput === undefined || validate(schema, run.structuredOutput).length > 0;
};

const failedMatch = (found) => (found ? { failureClass: found.failureClass, state: 'failed' } : null);

const paymentStop = (facts) => PAYMENT_CLASSES.includes(facts.billing?.failureClass) && facts.runFacts !== null;

const SLOT_RULES = Object.freeze({
  '1:agy_unavailable': (facts) => (facts.preparation?.reason === 'agy_unavailable' ? { failureClass: 'preparation_failed', state: 'failed' } : null),
  '2:startup': (facts) => {
    const run = facts.runFacts;
    if (!run || facts.startupStop || run.pluginStop || !failedExit(run) || !endedBeforePrompt(run)) return null;
    return failedMatch(evidence(facts, START_CLASSES));
  },
  '3:startup': (facts) => (facts.startupStop?.promptSent === false ? failedMatch(evidence(facts, START_CLASSES)) : null),
  '7:startup': (facts) => (facts.startupStop?.promptSent === true ? failedMatch(evidence(facts, AFTER_PROMPT_CLASSES)) : null),
  '7:startup_timeout': (facts) =>
    facts.startupStop?.promptSent === true && !evidence(facts, AFTER_PROMPT_CLASSES) ? { failureClass: 'startup_timeout', state: 'failed' } : null,
  '8:billing': (facts) => {
    const run = facts.runFacts;
    if (!run || facts.startupStop || !facts.billing?.failureClass || !failedEndSignal(run)) return null;
    return { failureClass: facts.billing.failureClass };
  },
  '10:billing': (facts, input) => (paymentStop(facts) && outputFailsSchema(input) ? { failureClass: facts.billing.failureClass, state: 'failed' } : null),
  '12:billing': (facts) => (paymentStop(facts) && responseEmpty(facts.runFacts) ? { failureClass: facts.billing.failureClass } : null),
});

/**
 * Answers one rule slot for a finished job.
 *
 * Rule 1 takes a failed version probe before the spawn. Rule 2 takes a run that exits on its own
 * before the prompt with startup evidence, and rule 3 a startup stop before the prompt with such
 * evidence. Rule 7 takes a startup stop after the prompt: sign-in or network evidence first, and
 * `startup_timeout` without evidence after the slow-MCP slot. Rules 8, 10 and 12 take the billing
 * evidence of a failed end signal, of a schema failure and of an empty response.
 *
 * @param {string} kind - The job kind of the table: review, gate, task or seed.
 * @param {string} slot - One of `SLOTS`.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').SlotMatch | null} The match, or null when the slot does not apply.
 */
export const matchSlot = (kind, slot, input) => (Object.hasOwn(SLOT_RULES, slot) ? SLOT_RULES[slot](slotFacts(input), input) : null);

const detailOf = (facts, outcome) => {
  const startup = (facts.startup?.matches ?? []).find((match) => match.failureClass === outcome.failureClass);
  if (startup) return { detail: startup.detail, source: startup.source };
  if (facts.billing?.failureClass === outcome.failureClass && facts.billing.detail) return { detail: facts.billing.detail, source: facts.billing.source };
  return null;
};

/**
 * Lists the notices that this module adds to a classification. A notice never changes the job state.
 *
 * The notices name the detail of a startup or billing class, such as a locked keyring, the
 * milestone of a startup timeout and the keyring as the second candidate of an unanswered sign-in
 * check. A run on an agy version without its own recorded entries gets no version notice.
 *
 * @param {string} kind - The job kind of the table.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
export const notices = (kind, input, outcome) => {
  const facts = slotFacts(input);
  const detail = outcome.failureClass ? detailOf(facts, outcome) : null;
  return [
    ...(detail ? [{ id: 'startup_detail', params: { failureClass: outcome.failureClass, detail: detail.detail, source: detail.source } }] : []),
    ...(detail?.detail === 'sign_in_check_unanswered' ? [{ id: 'sign_in_check_keyring', params: {} }] : []),
    ...(outcome.failureClass === 'startup_timeout' ? [{ id: 'startup_milestone', params: { milestone: facts.startupStop?.milestone ?? 'spawn' } }] : []),
  ];
};

