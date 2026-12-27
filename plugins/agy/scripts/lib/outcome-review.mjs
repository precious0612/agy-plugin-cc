// SPDX-License-Identifier: Apache-2.0
/** @file Answers the review rule slots and the shared pre-prompt and end-signal classes, and decides review job states, without effects. */

import { isSandboxedCommand } from './agy-tools.mjs';
import { permissionNotices } from './outcome-notices.mjs';
import { buildReviewResult } from './review-result.mjs';

/** Whether the outcome dispatcher applies the slots of this module; the owning package sets it once the slots are implemented. */
export const ACTIVE = true;

/**
 * The job facts that the review slots read, beside the RunFacts: `ClassifyInput.jobFacts` of a review or gate job.
 *
 * The worker merges the `jobFacts` of the kind settings, the facts that it records itself and the
 * facts that the review kind collects after the drain. Paths are repository text.
 *
 * @typedef {object} ReviewJobFacts
 * @property {boolean} cancelRequested - Whether `cancel.json` existed when the worker classified the job.
 * @property {{failureClass: string, message: string, reason?: string}} [preparation] - The preparation failure of a job without an agy run, such as a failed git call or a failed context write.
 * @property {object | null} [probe] - The facts of the permissions probe.
 * @property {object | null} [preflight] - The result of the preflight.
 * @property {string} [workspaceRoot] - The real path of the repository root, the cwd of the run.
 * @property {string | null} [contextDir] - The context folder of the run, or null in inline mode.
 * @property {{stubs?: object[], skipped?: object[]}} [manifest] -The input record: input mode, stubs and skipped files.
 * @property {{stepIndex: number | null, path: string, resolved: string | null, inside: boolean}[]} [readPaths] - The path of each read step that reached DONE or stayed open, resolved as the operating system resolves it after the run; `inside` is true within the repository root or the context folder. Review and gate jobs both record it.
 * @property {{before: import('./task-result.mjs').TaskDriftRecord, after: import('./task-result.mjs').TaskDriftRecord | null, change: {changed: boolean, partial?: boolean, added: string[], removed: string[], modified: string[]} | null}} [drift] - The drift records before the git facts and after the drain, and their difference.
 * @property {string[]} [missingGitProtections] - The labels of the git protections that the installed git lacks.
 * @property {boolean} [dirtyBranchReview] - Whether a branch review found a dirty working tree in its first drift record.
 * @property {string[]} [knownPaths] - The repository and diff paths that the location check of the review result accepts.
 * @property {'review' | 'adversarial-review' | 'gate'} [variant] - The review variant of the job.
 * @property {object} [schema] - The output schema that the run sent, for the review result of `buildResult`.
 * @property {import('./agy-events.mjs').LogFacts} [logFacts] - The diagnostic facts of the agy log after the drain.
 */

/** The rule slots that this module answers, as the rule tables of `outcome.mjs` name them. */
export const SLOTS = Object.freeze(['1', '2:interrupted', '2:usage_error', '2:config_error', '2:agent_error', '3:profile_unconfirmed', '4', '5', '8:interrupted', '8:timeout', '8:usage_error', '8:agent_error', '8:incomplete_run', '9', '10', '11', '12', '13', '14']);

const REVIEW_KINDS = new Set(['review', 'gate']);
const RULE2_CLASSES = new Set(['interrupted', 'usage_error', 'config_error', 'agent_error']);
// WHY: only these finished reasons have a known meaning; any other value means agy stopped for a reason the rules cannot judge.
const KNOWN_FINISHED_REASONS = new Set(['interrupted', 'print_timeout', 'error']);
// WHY: an exit 1 at startup names the rejected setting in its error text; only these three settings are known causes.
const CONFIG_TEXT = /\b(?:schema|model|agent)\b/i;
const TOOL_NAME = /^[a-z0-9_]{1,64}$/;

const factsOf = (input) => input.runFacts ?? null;
const jobOf = (input) => input.jobFacts ?? {};

const memo = new WeakMap();

/**
 * Builds the review result of a classification once per input.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./review-result.mjs').ReviewResult} The review result.
 */
const reviewOf = (input) => {
  if (!memo.has(input)) {
    const job = jobOf(input);
    memo.set(input, buildReviewResult(factsOf(input), input.expectation?.schema ?? null, { knownPaths: job.knownPaths ?? null }));
  }
  return memo.get(input);
};

/**
 * Tells whether a recorded plugin stop is real: a failed init check only counts when the init event arrived.
 *
 * The adapter judges a missing init only after agy exited on its own, so its stop record then reaches no live process.
 *
 * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the run.
 * @returns {boolean} True when the plugin stopped a live run before the prompt.
 */
const pluginStopped = (facts) => Boolean(facts.pluginStop) && !(facts.pluginStop.reason === 'init_check' && !facts.init);

const endedBeforePrompt = (facts) => facts?.promptSent === false;

// WHY: a later rule decides a run that these worker stops ended: the cancel rule decides a cancel, and rule 7 decides the other triggers.
const DECIDED_STOP_TRIGGERS = new Set(['cancel', 'stalled', 'timeout', 'workspace_removed', 'gate_abandoned']);

/**
 * Tells whether the worker stopped the run before its prompt with a signal that reached agy, for a trigger that a later rule decides.
 *
 * The worker records each stop with its phase and the signals that it delivered. A stop whose
 * every signal found agy already gone sent no signal, so the run still ended on its own.
 *
 * @param {import('./outcome.mjs').ClassifyInput['supervisionFacts'] | null | undefined} supervisionFacts - The facts of the supervision loop.
 * @returns {boolean} True for a delivered worker stop before the prompt.
 */
const workerStoppedBeforePrompt = (supervisionFacts) => {
  const stop = supervisionFacts?.stop;
  return Boolean(stop) && stop.phase === 'before_prompt' && DECIDED_STOP_TRIGGERS.has(stop.trigger) && (stop.signals ?? []).some((signal) => signal?.sent === true);
};

/**
 * Tells whether a run ended before its prompt without a plugin signal, the run condition of rule 2.
 *
 * A plugin signal is a stop that the adapter recorded, such as a failed init check, or a stop that
 * the worker delivered before the prompt, such as a cancel during the init wait.
 *
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @param {import('./outcome.mjs').ClassifyInput['supervisionFacts'] | null} [supervisionFacts] - The facts of the supervision loop; without them only a stop that the adapter recorded counts.
 * @returns {boolean} True for an end before the prompt that the plugin did not cause.
 */
export const endedOnItsOwnBeforePrompt = (facts, supervisionFacts = null) =>
  Boolean(facts) && endedBeforePrompt(facts) && !pluginStopped(facts) && !workerStoppedBeforePrompt(supervisionFacts);

/**
 * Tells whether the plugin stopped a run before its prompt because its init check failed, the init cause of rule 3.
 *
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @returns {boolean} True for a stop by the init check.
 */
export const stoppedByInitCheck = (facts) => Boolean(facts) && endedBeforePrompt(facts) && pluginStopped(facts) && facts.pluginStop.reason === 'init_check';

const textOf = (facts) => [facts.resultError, facts.agyError, facts.stderrTail].filter(Boolean).join('\n');

const rule2RunClass = (facts) => {
  if (facts.finishedReason === 'interrupted' || facts.exit.signal) return 'interrupted';
  if (facts.exit.code === 2) return 'usage_error';
  if (facts.exit.code === 1 && CONFIG_TEXT.test(textOf(facts))) return 'config_error';
  return 'agent_error';
};

const rule2ProbeClass = (probe) => {
  if (probe.exit?.signal) return 'interrupted';
  if (probe.exit?.code === 2) return 'usage_error';
  if (probe.exit?.code === 1 && CONFIG_TEXT.test(probe.stderrTail ?? '')) return 'config_error';
  return 'agent_error';
};

const probeFailedOnItsOwn = (probe) => Boolean(probe?.exit) && (probe.exit.code !== 0 || Boolean(probe.exit.signal)) && !probe.pluginStop;

/**
 * Names the rule-2 class of a job that ended before its prompt without a plugin signal, or null.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {string | null} The class, or null when rule 2 does not apply.
 */
const rule2Class = (input) => {
  const facts = factsOf(input);
  const job = jobOf(input);
  if (facts) return endedOnItsOwnBeforePrompt(facts, input.supervisionFacts) ? rule2RunClass(facts) : null;
  if (probeFailedOnItsOwn(job.probe)) return rule2ProbeClass(job.probe);
  return RULE2_CLASSES.has(job.preparation?.failureClass) ? job.preparation.failureClass : null;
};

const probeUnconfirmed = (probe) => Boolean(probe) && !probeFailedOnItsOwn(probe) && (probe.readable === false || Boolean(probe.missedBound) || probe.confirmation?.ok === false);

const profileStop = (input) => {
  const facts = factsOf(input);
  const job = jobOf(input);
  if (facts && endedBeforePrompt(facts) && pluginStopped(facts)) return facts.pluginStop.reason !== 'cancel';
  if (probeUnconfirmed(job.probe)) return true;
  return !facts && job.preparation?.failureClass === 'profile_unconfirmed';
};

const stepsOf = (facts) => facts?.toolSteps ?? [];
const reached = (step) => step.lastState === 'done' || step.open;

const effectSteps = (input) => stepsOf(factsOf(input)).filter((step) =>
  step.toolClass === 'effect' && !isSandboxedCommand(step, factsOf(input)?.agyVersion, jobOf(input).commandMode));

const effectReached = (input) => effectSteps(input).some(reached);

const outsideRead = (input) => {
  const reads = new Map((jobOf(input).readPaths ?? []).map((entry) => [entry.stepIndex, entry]));
  return stepsOf(factsOf(input)).some((step) => step.toolClass === 'read' && reached(step) && reads.get(step.stepIndex)?.inside === false);
};

/**
 * Names the rule-8 class of a run whose prompt went out, or null when every end signal reports success.
 *
 * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the run.
 * @returns {string | null} The class.
 */
const endSignalClass = (facts) => {
  const { exit, resultStatus, finishedReason } = facts;
  if (finishedReason === 'interrupted' || resultStatus === 'interrupted' || resultStatus === 'cancelled' || exit.signal) return 'interrupted';
  if (finishedReason === 'print_timeout' || facts.printTimeoutLine) return 'timeout';
  if (exit.code === 2) return 'usage_error';
  if (exit.spawnError || (exit.code !== 0 && exit.code !== null) || facts.agyError || finishedReason === 'error' || resultStatus === 'error') return 'agent_error';
  if (resultStatus !== 'success' || (finishedReason !== null && !KNOWN_FINISHED_REASONS.has(finishedReason))) return 'incomplete_run';
  return null;
};

const rule8Class = (input) => {
  const facts = factsOf(input);
  return facts && !endedBeforePrompt(facts) ? endSignalClass(facts) : null;
};

/**
 * Tells whether a run after its prompt holds a failed end signal, the condition of rule 8.
 *
 * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
 * @returns {boolean} True when an end signal of the run reports no success.
 */
export const failedEndSignal = (facts) => Boolean(facts) && !endedBeforePrompt(facts) && endSignalClass({ ...facts, exit: facts.exit ?? { code: null, signal: null, spawnError: null } }) !== null;

/**
 * Lists ERROR effect steps whose effect the review profile forbids even when agy supplies no denial text.
 *
 * Web errors use the codec's denial evidence because a fetch can fail without a permission decision.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job and run.
 * @returns {object[]} The steps.
 */
const unknownEffectErrors = (input) => effectSteps(input).filter((step) => step.lastState === 'error' && !step.deniedKind);

const denied = (input) => {
  const facts = factsOf(input);
  return Boolean(facts) && ((facts.denials?.length ?? 0) > 0 || unknownEffectErrors(input).length > 0);
};

const unknownReached = (facts) => stepsOf(facts).some((step) => step.toolClass === 'unknown' && reached(step));

const failed = (failureClass, extra = {}) => ({ failureClass, state: 'failed', ...extra });
const open = (failureClass) => ({ failureClass });

const degraded = (failureClass) => ({ failureClass, state: 'degraded' });

const preparationFailed = (input) => {
  const preparation = jobOf(input).preparation;
  return !factsOf(input) && Boolean(preparation) && (preparation.failureClass ?? 'preparation_failed') === 'preparation_failed';
};

const schemaInvalid = (input) => {
  if (!factsOf(input)) return null;
  const review = reviewOf(input);
  return review.valid ? null : failed('schema_invalid', { schemaErrors: review.schemaErrors });
};

// INVARIANT: each review slot reads only its own facts and returns null when they are absent.
const REVIEW_SLOTS = Object.freeze({
  1: (input) => (preparationFailed(input) ? failed('preparation_failed') : null),
  4: (input) => (effectReached(input) ? failed('read_only_violation') : null),
  5: (input) => (outsideRead(input) ? failed('outside_read') : null),
  9: (input) => (denied(input) ? open('soft_denied') : null),
  10: schemaInvalid,
  11: (input) => (unknownReached(factsOf(input)) ? degraded('unclassified_tool') : null),
  12: (input) => ((jobOf(input).manifest?.stubs?.length ?? 0) > 0 ? degraded('input_truncated') : null),
  13: (input) => (factsOf(input) && reviewOf(input).source === 'response' ? degraded('structured_output_missing') : null),
  14: (input) => (factsOf(input) ? { failureClass: null, state: 'completed' } : null),
});

const reviewSlot = (slot, input) => (Object.hasOwn(REVIEW_SLOTS, slot) ? REVIEW_SLOTS[slot](input) : null);

/**
 * Answers one rule slot for a finished job.
 *
 * Each slot returns null when the facts it reads are absent, so a missing upstream fact never
 * decides a job. The shared slots of rules 2, 3 and 8 answer every kind; the review slots answer
 * review and gate jobs only. A match of rules 8 and 9 leaves the state to `stateFor`.
 *
 * @param {string} kind - The job kind of the table: review, gate, task or seed.
 * @param {string} slot - One of `SLOTS`.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').SlotMatch | null} The match, or null when the slot does not apply.
 */
export const matchSlot = (kind, slot, input) => {
  if (slot.startsWith('2:')) return rule2Class(input) === slot.slice(2) ? failed(slot.slice(2)) : null;
  if (slot === '3:profile_unconfirmed') return profileStop(input) ? failed('profile_unconfirmed') : null;
  if (slot.startsWith('8:')) return rule8Class(input) === slot.slice(2) ? open(slot.slice(2)) : null;
  return REVIEW_KINDS.has(kind) ? reviewSlot(slot, input) : null;
};

const checkedName = (name) => (typeof name === 'string' && TOOL_NAME.test(name) ? name : 'unnamed');

const countBy = (values) => [...values.reduce((counts, value) => counts.set(value, (counts.get(value) ?? 0) + 1), new Map())];

const notice = (id, params) => (params ? { id, params } : { id });

const driftNotices = (job) => {
  const change = job.drift?.change;
  const partial = Boolean(change?.partial) || Boolean(job.drift?.before?.fingerprint?.partial) || Boolean(job.drift?.after?.fingerprint?.partial);
  return [
    ...(change?.changed ? [notice('drift', { added: change.added.length, removed: change.removed.length, modified: change.modified.length })] : []),
    ...(partial ? [notice('drift_partial')] : []),
    ...(job.dirtyBranchReview ? [notice('dirty_branch_review')] : []),
  ];
};

const runNotices = (facts, effectErrorSteps, commandMode) => {
  if (!facts) return [];
  // WHY: separate unindexed steps can share a null index, so a forbidden effect error cannot hide a sandboxed command error.
  const otherErrors = (facts.otherToolErrors ?? []).filter(({ stepIndex, tool }) =>
    !effectErrorSteps.has(stepIndex) || isSandboxedCommand({ name: tool }, facts.agyVersion, commandMode));
  const unknownTools = stepsOf(facts).filter((step) => step.toolClass === 'unknown' && reached(step));
  return [
    ...(facts.decodeFailures > 0 ? [notice('decode_failures', { count: facts.decodeFailures })] : []),
    ...(facts.unknownEvents > 0 ? [notice('unknown_events', { count: facts.unknownEvents })] : []),
    ...((facts.unknownStderrLines ?? 0) > 0 ? [notice('unknown_stderr_lines', { count: facts.unknownStderrLines })] : []),
    ...countBy(otherErrors.map((error) => checkedName(error.tool))).map(([tool, count]) => notice('other_tool_error', { tool, count })),
    ...countBy(unknownTools.map((step) => checkedName(step.name))).map(([tool, count]) => notice('unclassified_tool', { tool, count })),
  ];
};

const resultNotices = (input) => {
  if (!factsOf(input)) return [];
  const review = reviewOf(input);
  const unknownPaths = review.locationNotices.filter((entry) => entry.reason === 'unknown_path').length;
  const lineOrder = review.locationNotices.filter((entry) => entry.reason === 'line_order').length;
  return [
    ...(review.schemaEchoDiffers ? [notice('schema_echo_differs')] : []),
    ...(review.valid && review.source === 'response' ? [notice('structured_output_missing')] : []),
    ...(unknownPaths + lineOrder > 0 ? [notice('location', { unknownPaths, lineOrder })] : []),
  ];
};

const inputNotices = (job) => [
  ...((job.manifest?.stubs?.length ?? 0) > 0 ? [notice('input_stubs', { count: job.manifest.stubs.length })] : []),
  ...((job.manifest?.skipped?.length ?? 0) > 0 ? [notice('input_skipped', { count: job.manifest.skipped.length })] : []),
  ...(job.missingGitProtections ?? []).map((protection) => notice('git_protection_missing', { protection })),
];

/**
 * Lists the notices that this module adds to a classification. A notice never changes the job state.
 *
 * The notices quote counts, checked tool names and fixed labels only: drift, a partial drift check,
 * a dirty branch review, decode failures, unknown events and stderr lines, other tool errors,
 * unknown tools, a differing schema echo, a review from the response, location problems, input
 * stubs and skipped files, missing git protections and the permission decision.
 *
 * @param {string} kind - The job kind of the table.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
export const notices = (kind, input, outcome) => {
  if (!REVIEW_KINDS.has(kind)) return [];
  const facts = factsOf(input);
  const job = jobOf(input);
  const effectErrorSteps = new Set(unknownEffectErrors(input).map((step) => step.stepIndex));
  return [...driftNotices(job), ...runNotices(facts, effectErrorSteps, job.commandMode), ...resultNotices(input), ...inputNotices(job), ...permissionNotices(input, true)];
};

const responseTextOf = (facts) => {
  const value = facts?.responseText ?? facts?.response ?? null;
  return typeof value === 'string' && value.trim() !== '';
};

const isRule8Like = (slot) => slot.startsWith('8:') || (slot.startsWith('7:') && slot !== '7:gate_abandoned');

/**
 * Decides the job state of a slot match that leaves the state open, by the state column of this kind's rules.
 *
 * Rules 7 and 8 end degraded with a valid review, partial with response text and failed
 * otherwise. Rule 9 ends degraded with a valid review and failed otherwise. The fan-out slot ends
 * degraded, the cancel slot ends cancelled, and every other open match fails.
 *
 * @param {string} slot - The deciding slot.
 * @param {import('./outcome.mjs').SlotMatch} match - The match of the slot.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').Outcome['state']} The job state.
 */
export const stateFor = (slot, match, input) => {
  if (slot === '6') return 'cancelled';
  if (slot === '5a' || slot === '11' || slot === '12' || slot === '13') return 'degraded';
  const facts = factsOf(input);
  const valid = Boolean(facts) && reviewOf(input).valid;
  if (isRule8Like(slot)) {
    if (valid) return 'degraded';
    return responseTextOf(facts) ? 'partial' : 'failed';
  }
  if (slot === '9' || slot.startsWith('9:')) return valid ? 'degraded' : 'failed';
  return 'failed';
};
