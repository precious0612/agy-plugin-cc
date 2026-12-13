// SPDX-License-Identifier: Apache-2.0
/** @file Maps the facts of a finished job to exactly one Outcome by applying the rule slots of its kind in their fixed order, without effects. */

import * as conflictRules from './outcome-conflicts.mjs';
import * as gateRules from './outcome-gate.mjs';
import * as reviewRules from './outcome-review.mjs';
import * as seedRules from './outcome-seed.mjs';
import * as startupRules from './outcome-startup.mjs';
import * as supervisionRules from './outcome-supervision.mjs';
import * as taskRules from './outcome-task.mjs';
import { validate } from './schema-check.mjs';

/**
 * The classified end of a run.
 *
 * @typedef {object} Outcome
 * @property {'completed' | 'degraded' | 'partial' | 'failed' | 'cancelled'} state - The terminal job state.
 * @property {string | null} failureClass - The failure class, or null for a run without one.
 * @property {import('./schema-check.mjs').SchemaError[]} schemaErrors - The violations of the structured output.
 * @property {object} [part] - The named part of an `inherited_config_conflict`: the conflict id, part, scope, file label and confidence.
 * @property {string[]} [qualifications] - The classes that a deciding rule hides but the result still shows, such as `read_only_violation` under a cancel.
 * @property {string} [message] - The plugin text of a failure before any agy process, such as a preparation failure.
 */

/**
 * What the job expects from a successful run.
 *
 * @typedef {object} Expectation
 * @property {object | null} schema - The output schema that the structured output must satisfy, or null when the job expects none.
 */

/**
 * One notice of a classification. A notice never changes the job state.
 *
 * @typedef {object} Notice
 * @property {string} id - The fixed notice id, such as `drift` or `decode_failures`.
 * @property {Record<string, string | number>} [params] - The counts, checked tool names and fixed labels that the notice quotes.
 * @property {{part: string, scope: string, fileLabel: string | null}[]} [candidates] - The configuration parts that a candidate notice names; their file labels can come from configuration, so views show them only inside the delegate block.
 */

/**
 * Everything that the rule slots read about one finished job.
 *
 * @typedef {object} ClassifyInput
 * @property {'review' | 'task' | 'gate' | 'seed'} kind - The job kind.
 * @property {object} request - The content of `request.json`.
 * @property {import('./agy-events.mjs').RunFacts | null} runFacts - The facts of the agy run, or null when no agy process started.
 * @property {import('./supervision.mjs').SupervisionFacts | null} supervisionFacts - The facts of the supervision loop: stops with their reasons, lease and slot waits.
 * @property {object | null} jobFacts - The kind and preflight facts: cancel record, preparation failure, conflict facts, review input bounds, task writes and seed ledger checks.
 * @property {Expectation} expectation - What the job expects from a successful run.
 */

/**
 * The answer of one rule slot.
 *
 * @typedef {object} SlotMatch
 * @property {string | null} failureClass - The class that the slot assigns, or null for a cancelled or completed run.
 * @property {Outcome['state']} [state] - The job state; when absent, the kind module of the table decides it with `stateFor`.
 * @property {import('./schema-check.mjs').SchemaError[]} [schemaErrors] - The schema violations that the slot found.
 * @property {object} [part] - The named part of a conflict.
 */

/**
 * The classification of one job.
 *
 * @typedef {object} Classification
 * @property {Outcome} outcome - The outcome.
 * @property {Notice[]} notices - The notices of every active rule module.
 * @property {string | null} slot - The slot that decided, or null when the minimal policy decided.
 */

/**
 * The interface of a rule module. `ACTIVE` stays false until the owning package implements the module.
 *
 * @typedef {object} RuleModule
 * @property {boolean} ACTIVE - Whether the dispatcher applies the slots of the module.
 * @property {readonly string[]} SLOTS - The slot ids that the module answers.
 * @property {(kind: string, slot: string, input: ClassifyInput) => SlotMatch | null} matchSlot - Answers one slot.
 * @property {(kind: string, input: ClassifyInput, outcome: Outcome) => Notice[]} notices - Lists the notices of the module.
 * @property {(slot: string, match: SlotMatch, input: ClassifyInput) => Outcome['state']} [stateFor] - Decides the job state of a match without one; kind modules only.
 */

// WHY: only these finished reasons have a known meaning; any other value means agy stopped for a reason the policy cannot judge.
const KNOWN_FINISHED_REASONS = new Set(['interrupted', 'print_timeout', 'error']);

/**
 * Names the class of a failed exit or a failed status, in the order of the end-signal rule.
 *
 * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the run.
 * @returns {string | null} The class, or null when the exit and the status both report success.
 */
const endSignalClass = (facts) => {
  const { exit, resultStatus, finishedReason, agyError } = facts;
  if (finishedReason === 'interrupted' || resultStatus === 'interrupted' || resultStatus === 'cancelled' || exit.signal) {
    return 'interrupted';
  }
  if (finishedReason === 'print_timeout') return 'timeout';
  if (exit.code === 2) return 'usage_error';
  if (exit.spawnError || exit.code !== 0 || agyError || finishedReason === 'error' || resultStatus === 'error') {
    return 'agent_error';
  }
  if (resultStatus !== 'success' || (finishedReason !== null && !KNOWN_FINISHED_REASONS.has(finishedReason))) {
    return 'incomplete_run';
  }
  return null;
};

const failed = (failureClass, schemaErrors = []) => ({ state: 'failed', failureClass, schemaErrors });

/**
 * Classifies a finished run under the minimal policy.
 *
 * A run is completed only when four facts hold: exit 0, status SUCCESS, no denial and structured
 * output that satisfies the expected schema. Every other run fails. The checks run in a fixed
 * order: a failed exit or status first, a denial (`soft_denied`) second and a schema failure
 * (`schema_invalid`) third, so each run maps to exactly one class. `classifyJob` falls back to
 * this policy when no active rule slot decides.
 *
 * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the run.
 * @param {Expectation} expectation - What the job expects from the run.
 * @returns {Outcome} The outcome.
 */
export const classify = (facts, expectation) => {
  const endClass = endSignalClass(facts);
  if (endClass) return failed(endClass);
  if (facts.denials.length > 0) return failed('soft_denied');
  if (expectation.schema) {
    const schemaErrors =
      facts.structuredOutput === null
        ? [{ path: '', message: 'The run returned no structured output.' }]
        : validate(expectation.schema, facts.structuredOutput);
    if (schemaErrors.length > 0) return failed('schema_invalid', schemaErrors);
  }
  return { state: 'completed', failureClass: null, schemaErrors: [] };
};

const REVIEW = reviewRules;
const TASK = taskRules;
const SEED = seedRules;
const GATE = gateRules;
const CONFLICTS = conflictRules;
const STARTUP = startupRules;
const SUPERVISION = supervisionRules;

// INVARIANT: the cancel slot follows the pre-prompt rules 1 to 3 and precedes the safety rules, so a
// cancelled job shows cancelled at once and a safety finding becomes a qualification.
const PRE_PROMPT_SLOTS = (kindModule, profileOwner) => [
  ['1c:K2', CONFLICTS],
  ['1c:K1-K3', CONFLICTS],
  ['2:interrupted', REVIEW],
  ['2:usage_error', REVIEW],
  ['2:K5', CONFLICTS],
  ['2:config_error', REVIEW],
  ['2:startup', STARTUP],
  ...(kindModule === TASK ? [['2:conversation_not_found', TASK]] : []),
  ['2:agent_error', REVIEW],
  ['3:K4', CONFLICTS],
  ['3:startup', STARTUP],
  ['3:profile_unconfirmed', profileOwner],
  ['6', SUPERVISION],
];

const STOP_SLOTS = (gate) => [
  ['7:startup', STARTUP],
  ['7:K6', CONFLICTS],
  ['7:startup_timeout', STARTUP],
  ...(gate ? [['7:gate_abandoned', GATE]] : []),
  ['7:supervision', SUPERVISION],
  ['8:K7', CONFLICTS],
  ['8:interrupted', REVIEW],
  ['8:timeout', REVIEW],
  ['8:usage_error', REVIEW],
  ['8:billing', STARTUP],
  ['8:agent_error', REVIEW],
  ['8:incomplete_run', REVIEW],
];

const reviewTable = (gate) => [
  ...(gate ? [['1a', SUPERVISION]] : []),
  ['1b', SUPERVISION],
  ['1:agy_unavailable', STARTUP],
  ['1', REVIEW],
  ...PRE_PROMPT_SLOTS(REVIEW, REVIEW),
  ['4', REVIEW],
  ['5', REVIEW],
  ...STOP_SLOTS(gate),
  ['9:K8', CONFLICTS],
  ['9', REVIEW],
  ['10:billing', STARTUP],
  ['10', REVIEW],
  // WHY: a review that starts an agy subagent ends degraded, so its fan-out slot sits among the qualifications.
  ['5a', SUPERVISION],
  ['11', REVIEW],
  ['12', REVIEW],
  ['13', REVIEW],
  ['14', REVIEW],
];

/**
 * The rule slots of each kind, in the order of the design. Each entry names a slot and the rule module that answers it.
 */
export const RULE_TABLES = Object.freeze({
  review: Object.freeze(reviewTable(false)),
  gate: Object.freeze(reviewTable(true)),
  task: Object.freeze([
    ['1:agy_unavailable', STARTUP],
    ['1', TASK],
    ...PRE_PROMPT_SLOTS(TASK, TASK),
    ['4', TASK],
    ['4a', TASK],
    ['5', TASK],
    ...STOP_SLOTS(false),
    ['9:K8', CONFLICTS],
    ['9', TASK],
    ['10:K8', CONFLICTS],
    ['10', TASK],
    ['11', TASK],
    ['12:billing', STARTUP],
    ['12', TASK],
    ['13', TASK],
    ['14', TASK],
  ]),
  seed: Object.freeze([
    ['0', SEED],
    ['1:agy_unavailable', STARTUP],
    ['1', SEED],
    ...PRE_PROMPT_SLOTS(SEED, REVIEW),
    ['4', SEED],
    ['5', SEED],
    ...STOP_SLOTS(false),
    ['9', SEED],
    ['10:billing', STARTUP],
    ['11', SEED],
    ['12', SEED],
  ]),
});

/** The kind module that decides the job state of a match without one. */
export const KIND_MODULES = Object.freeze({ review: REVIEW, gate: GATE, task: TASK, seed: SEED });

/** The safety slots whose matches become qualifications when the cancel slot decides. */
export const SAFETY_SLOTS = Object.freeze(new Set(['4', '4a', '5', '5a']));

// WHY: the fan-out slot sits after the rules 7 to 10, so its match must stay visible when one of them decides; the gate failure policy reads it.
const FANOUT_SLOT = '5a';

const fallback = (input) => {
  if (input.runFacts) return classify(input.runFacts, input.expectation);
  const preparation = input.jobFacts?.preparation;
  return { ...failed(preparation?.failureClass ?? 'preparation_failed'), ...(preparation?.message ? { message: preparation.message } : {}) };
};

const activeEntries = (kind) => (RULE_TABLES[kind] ?? []).filter(([, owner]) => owner.ACTIVE);

const firstMatch = (kind, entries, input) => {
  for (const [slot, owner] of entries) {
    const match = owner.matchSlot(kind, slot, input);
    if (match) return { slot, match };
  }
  return null;
};

const stateOf = (kind, slot, match, input) => {
  if (match.state) return match.state;
  const kindModule = KIND_MODULES[kind];
  return kindModule?.ACTIVE && kindModule.stateFor ? kindModule.stateFor(slot, match, input) : 'failed';
};

const hiddenSlot = (slot) => (candidate) => (slot === '6' ? SAFETY_SLOTS.has(candidate) : candidate === FANOUT_SLOT && candidate !== slot);

const qualificationsOf = (kind, slot, entries, input) =>
  entries
    .filter(([candidate]) => hiddenSlot(slot)(candidate))
    .map(([candidate, owner]) => owner.matchSlot(kind, candidate, input)?.failureClass)
    .filter(Boolean);

const noticesOf = (kind, entries, input, outcome) =>
  [...new Set(entries.map(([, owner]) => owner))].flatMap((owner) => owner.notices(kind, input, outcome));

/**
 * Classifies a finished job by the rule slots of its kind.
 *
 * The dispatcher walks the slots of the kind in order and applies only the slots of active rule
 * modules. The first slot that answers decides the class, and the kind module decides the job
 * state when the slot leaves it open. When the cancel slot decides, the matches of the safety slots
 * become qualifications. When any other slot decides, a match of the fan-out slot becomes a
 * qualification, so no rule hides an agy subagent. Every active module then adds its notices.
 * When no active slot answers, the minimal policy of `classify` decides a run with facts, and a
 * job without an agy run fails with the class and message of its preparation failure.
 *
 * @param {ClassifyInput} input - The facts of the job.
 * @returns {Classification} The outcome, its notices and the deciding slot.
 */
export const classifyJob = (input) => {
  const entries = activeEntries(input.kind);
  const decided = firstMatch(input.kind, entries, input);
  if (!decided) {
    const outcome = fallback(input);
    return { outcome, notices: noticesOf(input.kind, entries, input, outcome), slot: null };
  }
  const { slot, match } = decided;
  const qualifications = qualificationsOf(input.kind, slot, entries, input);
  // WHY: a job that ended before any agy process keeps the preparation text, so its result names the cause.
  const message = input.runFacts ? null : input.jobFacts?.preparation?.message ?? null;
  const outcome = {
    state: stateOf(input.kind, slot, match, input),
    failureClass: match.failureClass,
    schemaErrors: match.schemaErrors ?? [],
    ...(match.part ? { part: match.part } : {}),
    ...(qualifications.length > 0 ? { qualifications } : {}),
    ...(message ? { message } : {}),
  };
  return { outcome, notices: noticesOf(input.kind, entries, input, outcome), slot };
};
