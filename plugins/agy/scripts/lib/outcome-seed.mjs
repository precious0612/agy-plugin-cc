// SPDX-License-Identifier: Apache-2.0
/** @file Answers the seed rule slots and decides seed job states, without effects. */

import { classify } from './outcome.mjs';

/**
 * The seed facts that the kind and the worker add to `ClassifyInput.jobFacts`.
 *
 * @typedef {object} SeedJobFacts
 * @property {boolean} [cancelRequested] - Whether `cancel.json` existed when the worker classified the job.
 * @property {{failureClass: string, message: string}} [preparation] - The failure before any agy process, such as `transfer_superseded`.
 * @property {{ledgerNumberAtPreview: number, newestLedgerNumber: number, newer?: import('./state-transfers.mjs').LedgerRecord | null} | undefined} transfer - The ledger numbers that the seed read under the transfer lease, and the newer record when one exists; absent when the seed stopped before that read.
 */

/** Whether the outcome dispatcher applies the slots of this module; the owning package sets it once the slots are implemented. */
export const ACTIVE = true;

/** The rule slots that this module answers, as the rule tables of `outcome.mjs` name them. */
export const SLOTS = Object.freeze(['0', '1', '4', '5', '9', '11', '12']);

const NO_SCHEMA = Object.freeze({ schema: null });

const hasText = (value) => typeof value === 'string' && value.trim().length > 0;

const reached = (step) => step.lastState === 'done' || step.open === true;

// WHY: the census reports a step by its last state; a fan-out tool or a reported subagent counts as fan-out, every other reached step as a tool action.
const fanoutReached = (facts) =>
  (facts.toolSteps ?? []).some((step) => step.toolClass === 'fanout' && reached(step)) ||
  (facts.census ?? []).some((entry) => entry.toolClass === 'fanout' && entry.done + entry.open > 0) ||
  (facts.subagents ?? []).length > 0;

const toolActionReached = (facts) =>
  (facts.toolSteps ?? []).some((step) => step.toolClass !== 'fanout' && reached(step)) ||
  (facts.census ?? []).some((entry) => entry.toolClass !== 'fanout' && entry.done + entry.open > 0);

// INVARIANT: a clean end has exit 0, no signal, no AGY_ERROR and status SUCCESS, the end signal of the shared rules.
const cleanEnd = (facts) => classify({ ...facts, denials: [] }, NO_SCHEMA).state === 'completed';

const superseded = (jobFacts) =>
  jobFacts?.preparation?.failureClass === 'transfer_superseded' ||
  (jobFacts?.transfer !== undefined && jobFacts.transfer.newestLedgerNumber > jobFacts.transfer.ledgerNumberAtPreview);

const failedWith = (failureClass) => ({ failureClass, state: 'failed' });

/**
 * The answer of each slot for a seed job. Each answer reads the facts that its rule names and nothing else.
 *
 * @type {Readonly<Record<string, (input: import('./outcome.mjs').ClassifyInput) => import('./outcome.mjs').SlotMatch | null>>}
 */
const SLOT_RULES = Object.freeze({
  0: ({ runFacts, jobFacts }) => (runFacts === null && superseded(jobFacts) ? failedWith('transfer_superseded') : null),
  1: ({ runFacts, jobFacts, supervisionFacts }) => {
    if (runFacts !== null || jobFacts?.cancelRequested) return null;
    if (supervisionFacts?.leaseWait?.exceeded) return failedWith('preparation_failed');
    return jobFacts?.preparation ? failedWith(jobFacts.preparation.failureClass ?? 'preparation_failed') : null;
  },
  4: ({ runFacts }) => (runFacts && fanoutReached(runFacts) ? { failureClass: 'fanout_unverified' } : null),
  5: ({ runFacts }) => (runFacts && toolActionReached(runFacts) ? { failureClass: 'seed_tool_action' } : null),
  9: ({ runFacts }) => (runFacts && runFacts.denials.length > 0 ? { failureClass: 'soft_denied' } : null),
  11: ({ runFacts }) => (runFacts && cleanEnd(runFacts) && !hasText(runFacts.response) ? { failureClass: 'empty_response' } : null),
  12: ({ runFacts }) => {
    if (!runFacts || !cleanEnd(runFacts) || runFacts.denials.length > 0 || !hasText(runFacts.response)) return null;
    if (fanoutReached(runFacts) || toolActionReached(runFacts)) return null;
    // WHY: the seed exists only for its conversation, so a run without a conversation id never completes.
    return runFacts.conversationId ? { failureClass: null, state: 'completed' } : failedWith('incomplete_run');
  },
});

/**
 * Answers one rule slot for a finished seed job.
 *
 * Slot 0 matches a newer ledger number under the transfer lease without an agy process. Slot 1
 * matches a job without an agy run and without a cancel record whose lease waits passed the queue
 * bound or whose preparation failed; a preflight refusal stays for slot 1c. Slot 4 matches a
 * fan-out step that reached DONE or stayed open, before slot 5 matches any other such tool step,
 * because a fan-out step is also a tool step. Slot 9 matches denial evidence. Slot 11 matches a
 * clean SUCCESS with an empty response. Slot 12 matches a clean SUCCESS with a response, no denial
 * and no reached tool step: completed with a conversation id, `incomplete_run` without one. Every
 * other run stays for the shared slots or the minimal policy, so a partly active table never
 * completes a run that the shared slots would fail.
 *
 * @param {string} kind - The job kind of the table: review, gate, task or seed.
 * @param {string} slot - One of `SLOTS`.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job; `jobFacts` holds the SeedJobFacts.
 * @returns {import('./outcome.mjs').SlotMatch | null} The match, or null when the slot does not apply.
 */
export const matchSlot = (kind, slot, input) => (kind === 'seed' && Object.hasOwn(SLOT_RULES, slot) ? SLOT_RULES[slot](input) : null);

/**
 * Lists the notices that this module adds to a classification. A notice never changes the job state.
 *
 * The seed rules add no classification notice; the transfer result carries its fixed notices.
 *
 * @param {string} kind - The job kind of the table.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices: none.
 */
export const notices = (kind, input, outcome) => [];

/**
 * Decides the job state of a slot match that leaves the state open, by the state column of the seed rules.
 *
 * Slot 9 gives degraded when the run has a response and failed otherwise. Slot 12 gives
 * completed without a class. Every other slot of the seed table gives failed, except the cancel
 * slot, whose match names its own state.
 *
 * @param {string} slot - The deciding slot.
 * @param {import('./outcome.mjs').SlotMatch} match - The match of the slot.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').Outcome['state']} The job state.
 */
export const stateFor = (slot, match, input) => {
  if (slot === '9') return hasText(input.runFacts?.response) ? 'degraded' : 'failed';
  if (slot === '12' && match.failureClass === null) return 'completed';
  return 'failed';
};
