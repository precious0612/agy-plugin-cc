// SPDX-License-Identifier: Apache-2.0
/** @file Answers the supervision slots: the slot and lease waits, fan-out, the cancel rule and the supervision stops, without effects. */

/** Whether the outcome dispatcher applies the slots of this module; the owning package sets it once the slots are implemented. */
export const ACTIVE = true;

/** The rule slots that this module answers, as the rule tables of `outcome.mjs` name them. */
export const SLOTS = Object.freeze(['1a', '1b', '5a', '6', '7:supervision']);

/**
 * The facts that the slots of this module read from a ClassifyInput, with the input path of each.
 *
 * Slot 6 answers in every table with the state cancelled. Slots 1a and 1b answer only in the
 * review and gate tables with the state failed. Slots 5a and 7 leave the state to the kind module
 * of the table, which gives a review with a fan-out step the state degraded.
 *
 * @typedef {object} SupervisionSlotFacts
 * @property {boolean} agyStarted - Whether `runFacts` is not null; slots 1a and 1b answer only without an agy run.
 * @property {boolean} cancelRequested - `jobFacts.cancelRequested`, which the worker sets from `cancel.json`; slot 6 answers on it, and slots 1a and 1b answer only without it.
 * @property {{bound: 'queue' | 'gate_slot', exceeded: boolean} | null} leaseWait - `supervisionFacts.leaseWait`; slot 1a reads the gate-slot bound and slot 1b the queue bound.
 * @property {import('./supervision.mjs').StopFact | null} stop - `supervisionFacts.stop`; slot 7 answers on the triggers stalled, timeout and workspace_removed before the result line.
 * @property {number} fanoutSteps - The fan-out steps that reached DONE or stayed open, from the tool census of the run facts (`runFacts.census`, the entries of the fan-out class); slot 5a answers on a positive count.
 * @property {boolean} validReviewResult - Whether a valid ReviewResult exists, `jobFacts.validReviewResult` of the review facts (`import('./outcome-review.mjs').ReviewJobFacts`); slot 5a answers only with one.
 * @property {number} survivors - `supervisionFacts.survivors`, the verified processes that the drain record names as still alive; a positive count adds a notice.
 */

// WHY: these stop triggers end a run early under rule 7; the cancel, startup, gate and result-wait stops belong to other slots or to notices.
const RULE_SEVEN_TRIGGERS = new Set(['stalled', 'timeout', 'workspace_removed']);
const LEASE_SLOTS = Object.freeze({ '1a': ['gate_slot', 'parallel_cap'], '1b': ['queue', 'preparation_failed'] });

const fanoutCount = (census) =>
  (Array.isArray(census) ? census : []).filter((entry) => entry?.toolClass === 'fanout').reduce((sum, entry) => sum + (entry.done ?? 0) + (entry.open ?? 0), 0);

/**
 * Projects a ClassifyInput onto the facts that the supervision slots read.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {SupervisionSlotFacts} The projection.
 */
export const slotFacts = (input) => ({
  agyStarted: input.runFacts !== null && input.runFacts !== undefined,
  cancelRequested: input.jobFacts?.cancelRequested === true,
  leaseWait: input.supervisionFacts?.leaseWait ?? null,
  stop: input.supervisionFacts?.stop ?? null,
  fanoutSteps: fanoutCount(input.runFacts?.census),
  validReviewResult: input.jobFacts?.validReviewResult === true,
  survivors: input.supervisionFacts?.survivors ?? 0,
});

const leaseSlot = (slot, facts) => {
  const [bound, failureClass] = LEASE_SLOTS[slot];
  const wait = facts.leaseWait;
  return wait?.bound === bound && wait.exceeded && !facts.agyStarted && !facts.cancelRequested ? { failureClass, state: 'failed' } : null;
};

const SLOT_RULES = Object.freeze({
  '1a': (facts) => leaseSlot('1a', facts),
  '1b': (facts) => leaseSlot('1b', facts),
  '5a': (facts) => (facts.fanoutSteps > 0 && facts.validReviewResult ? { failureClass: 'fanout_unverified' } : null),
  6: (facts) => (facts.cancelRequested ? { failureClass: null, state: 'cancelled' } : null),
  '7:supervision': (facts) =>
    facts.stop && RULE_SEVEN_TRIGGERS.has(facts.stop.trigger) && facts.stop.phase !== 'after_result' ? { failureClass: facts.stop.trigger } : null,
});

/**
 * Answers one rule slot for a finished job.
 *
 * Slots 1a and 1b answer when the lease waits of a job without an agy run and without a cancel
 * passed their bound. Slot 5a answers when a fan-out step reached DONE or stayed open in a run
 * with a valid ReviewResult. Slot 6 answers on `cancel.json` with the state cancelled. Slot 7
 * answers when the worker stopped the run before its result line at the quiet threshold, at the
 * backstop or for a vanished workspace root.
 *
 * @param {string} kind - The job kind of the table: review, gate, task or seed.
 * @param {string} slot - One of `SLOTS`.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').SlotMatch | null} The match, or null when the slot does not apply.
 */
export const matchSlot = (kind, slot, input) => (SLOT_RULES[slot] ? SLOT_RULES[slot](slotFacts(input)) : null);

/**
 * Lists the notices that this module adds to a classification. A notice never changes the job state.
 *
 * A supervision stop after the result keeps the class of the result and adds `stop_after_result`.
 * A stop of agy that outlived its result adds `result_wait_stop`. Verified processes that survived
 * containment add `drain_survivors` with their count.
 *
 * @param {string} kind - The job kind of the table.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
export const notices = (kind, input, outcome) => {
  const facts = slotFacts(input);
  const stop = facts.stop;
  return [
    ...(stop && RULE_SEVEN_TRIGGERS.has(stop.trigger) && stop.phase === 'after_result' ? [{ id: 'stop_after_result', params: { trigger: stop.trigger } }] : []),
    ...(stop?.trigger === 'result_wait' ? [{ id: 'result_wait_stop' }] : []),
    ...(facts.survivors > 0 ? [{ id: 'drain_survivors', params: { count: facts.survivors } }] : []),
  ];
};
