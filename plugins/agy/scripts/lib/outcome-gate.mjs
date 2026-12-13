// SPDX-License-Identifier: Apache-2.0
/** @file Answers the gate-only rule slot and decides gate job states by the review rules, without effects. */

import * as reviewRules from './outcome-review.mjs';

/** Whether the outcome dispatcher applies the slots of this module; the owning package sets it once the slots are implemented. */
export const ACTIVE = true;

/** The rule slots that this module answers, as the rule tables of `outcome.mjs` name them. */
export const SLOTS = Object.freeze(['7:gate_abandoned']);

/**
 * The reason of a supervision stop after the Stop entry that waits for a gate job is gone.
 *
 * The worker records it in the supervision facts and writes no `cancel.json` for such a stop.
 *
 * @typedef {'waiter_gone'} WaiterStopReason
 */

/**
 * The facts of a gate job that the slot `7:gate_abandoned` reads from the classify input.
 *
 * @typedef {object} GateAbandonFacts
 * @property {WaiterStopReason | null} stopReason - The reason of the supervision stop of the run, from `supervisionFacts`; null without a stop.
 * @property {boolean} cancelRequested - Whether `cancel.json` exists, from `jobFacts`; a waiter stop has none.
 */

/**
 * Reads the facts of the slot from a classify input.
 *
 * The worker records a waiter stop as the stop trigger `gate_abandoned` with the source `waiter`,
 * or as the stop reason `waiter_gone`; each form counts.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {GateAbandonFacts} The slot facts.
 */
export const abandonFacts = (input) => {
  const supervision = input.supervisionFacts ?? {};
  const stop = supervision.stop ?? null;
  const waiterStop = supervision.stopReason === 'waiter_gone' || stop?.trigger === 'gate_abandoned' || stop?.source === 'waiter' || stop?.reason === 'waiter_gone';
  return { stopReason: waiterStop ? 'waiter_gone' : null, cancelRequested: Boolean(input.jobFacts?.cancelRequested) };
};

/**
 * Answers one rule slot for a finished job.
 *
 * The slot `7:gate_abandoned` matches a gate job whose worker stopped the run because its waiter
 * was gone. The match fails the job, because no Stop entry waits for its verdict. A job with a
 * cancel request never matches: the cancel rule decides it.
 *
 * @param {string} kind - The job kind of the table: review, gate, task or seed.
 * @param {string} slot - One of `SLOTS`.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').SlotMatch | null} The match, or null when the slot does not apply.
 */
export const matchSlot = (kind, slot, input) => {
  if (kind !== 'gate' || slot !== '7:gate_abandoned') return null;
  const facts = abandonFacts(input);
  return facts.stopReason === 'waiter_gone' && !facts.cancelRequested ? { failureClass: 'gate_abandoned', state: 'failed' } : null;
};

/**
 * Lists the notices that this module adds to a classification. A notice never changes the job state.
 *
 * The gate slot adds no notice; the Stop entry shows its own notices.
 *
 * @param {string} kind - The job kind of the table.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices: always empty.
 */
export const notices = (kind, input, outcome) => [];

/**
 * Decides the job state of a slot match that leaves the state open, by the state column of this kind's rules.
 *
 * Gate jobs take the state column of the review rules, so this function and the review rule
 * module decide the same state for the same match. A gate run that starts an agy subagent
 * therefore ends degraded, like a review.
 *
 * @param {string} slot - The deciding slot.
 * @param {import('./outcome.mjs').SlotMatch} match - The match of the slot.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').Outcome['state']} The job state.
 */
export const stateFor = (slot, match, input) => reviewRules.stateFor(slot, match, input);
