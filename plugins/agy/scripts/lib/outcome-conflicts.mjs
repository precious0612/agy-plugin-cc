// SPDX-License-Identifier: Apache-2.0
/** @file Answers the inherited-configuration slots: rule 1c and the K refinements of rules 2, 3, 7, 8, 9 and 10, without effects. */

import { hooksFilesFor, ruleFiles } from './agy-conflicts.mjs';
import { endedOnItsOwnBeforePrompt, failedEndSignal, stoppedByInitCheck } from './outcome-review.mjs';

/** Whether the outcome dispatcher applies the slots of this module; the owning package sets it once the slots are implemented. */
export const ACTIVE = true;

/** The rule slots that this module answers, as the rule tables of `outcome.mjs` name them. */
export const SLOTS = Object.freeze(['1c:K2', '1c:K1-K3', '2:K5', '3:K4', '7:K6', '8:K7', '9:K8', '10:K8']);

/**
 * The notice ids that this module adds. Each notice quotes only counts and labels from fixed lists.
 *
 * `inherited_config_conflict` carries a conflict fact that no reached rule refines. The K9 and K7
 * candidate notices name the rule files and hooks files without changing the class: their params
 * hold the count, and their `candidates` hold each part with its scope and file label, which views
 * show only inside the delegate block. The other ids are the K10 notices.
 */
export const NOTICE_IDS = Object.freeze([
  'inherited_config_conflict',
  'schema_rule_files',
  'hook_error_candidates',
  'rule_file_large',
  'slow_start',
  'mode_fallback',
  'hooks_count_differs',
  'inherited_config_changed',
]);

/**
 * The facts of a ClassifyInput that the conflict slots and notices read.
 *
 * A slot reads only these fields. An absent field counts as no evidence, so a slot whose facts
 * do not exist yet never matches. Every refinement keeps the job state of the rule that it refines:
 * slots 1c, 2 and 3 set failed, and slots 7 to 10 leave the state to the kind module.
 *
 * @typedef {object} ConflictSlotFacts
 * @property {object} jobFacts - The kind and preflight facts of the job.
 * @property {boolean} jobFacts.cancelRequested - Whether `cancel.json` exists; rule 1c applies only without it.
 * @property {{refused: boolean, conflicts: import('./agy-conflicts.mjs').ConflictFact[], record: object} | null} [jobFacts.preflight] - The preflight result: slots 1c read `refused` and the K1, K2 and K3 facts of `conflicts`, and every slot reads `record` for the part.
 * @property {import('./agy-conflicts.mjs').ConflictFact[]} [jobFacts.runConflicts] - The K4 to K10 facts that `attribute` derived from the run.
 * @property {import('./agy-conflicts.mjs').DenialSource[]} [jobFacts.denialSources] - The source of each denial of the run.
 * @property {string | null} [jobFacts.predecessorDigest] - The inheritance digest of the job that a follow-up continues; null for a fresh job.
 * @property {(import('./agy-events.mjs').RunFacts & {promptSent?: boolean, pluginStop?: object | null, confirmation?: import('./agy-profiles-confirm.mjs').Confirmation | null}) | null} runFacts - The facts of the run; null when no agy process started, which slots 1c require.
 * @property {object | null} supervisionFacts - The stops of the supervision loop; slot 7:K6 reads a startup stop after the prompt without sign-in or network evidence.
 */

const CONFLICT_CLASS = 'inherited_config_conflict';
// WHY: rule 8 names these classes for a failed end signal; the K7 candidate notice belongs to them only.
const END_SIGNAL_CLASSES = new Set(['interrupted', 'timeout', 'usage_error', 'agent_error', 'incomplete_run']);

const runConflictsOf = (input) => (Array.isArray(input?.jobFacts?.runConflicts) ? input.jobFacts.runConflicts : []);
const preflightOf = (input) => input?.jobFacts?.preflight ?? null;
const factOf = (facts, ids) => ids.map((id) => facts.find((fact) => fact?.id === id)).find(Boolean) ?? null;

const preflightRefusal = (input, ids, failureClass) => {
  const preflight = preflightOf(input);
  if (input?.runFacts !== null || input?.jobFacts?.cancelRequested || !preflight?.refused) return null;
  const fact = factOf(preflight.conflicts ?? [], ids);
  return fact ? { failureClass, state: 'failed', part: fact } : null;
};

const runRefinement = (input, ids, holds, state) => {
  const fact = holds ? factOf(runConflictsOf(input), ids) : null;
  return fact ? { failureClass: CONFLICT_CLASS, part: fact, ...(state ? { state } : {}) } : null;
};

const approvalDenialEndedTurn = (runFacts) =>
  (runFacts?.denials ?? []).some((denial) => denial?.kind === 'approval_unavailable' || (denial?.kind === 'request_rejected' && !denial.continued));

const startupStopAfterPrompt = (supervisionFacts) => supervisionFacts?.stop?.trigger === 'startup' && supervisionFacts.stop.phase === 'after_prompt';

const SLOT_RULES = Object.freeze({
  '1c:K2': (input) => preflightRefusal(input, ['K2'], 'auth_required'),
  '1c:K1-K3': (input) => preflightRefusal(input, ['K1', 'K3'], CONFLICT_CLASS),
  '2:K5': (input) => runRefinement(input, ['K5'], endedOnItsOwnBeforePrompt(input?.runFacts), 'failed'),
  '3:K4': (input) => runRefinement(input, ['K4'], stoppedByInitCheck(input?.runFacts), 'failed'),
  '7:K6': (input) => runRefinement(input, ['K6'], Boolean(input?.runFacts) && startupStopAfterPrompt(input.supervisionFacts), null),
  '8:K7': (input) => runRefinement(input, ['K7'], failedEndSignal(input?.runFacts), null),
  '9:K8': (input) => runRefinement(input, ['K8'], approvalDenialEndedTurn(input?.runFacts), null),
  // WHY: only a request that the turn continued after can reach task rule 10, and print mode raises no such request.
  '10:K8': () => null,
});

/**
 * Answers one rule slot for a finished job.
 *
 * Slots 1c read the preflight refusal of a job without an agy process and without a cancel record;
 * K2 ranks ahead of K1 and K3. The refinements of rules 2, 3, 7, 8 and 9 read the run conflict facts
 * of `attribute` together with the condition of the rule that they refine. Every match names its part.
 *
 * @param {string} kind - The job kind of the table: review, gate, task or seed.
 * @param {string} slot - One of `SLOTS`.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').SlotMatch | null} The match, or null when the slot does not apply.
 */
export const matchSlot = (kind, slot, input) => (Object.hasOwn(SLOT_RULES, slot) ? SLOT_RULES[slot](input) : null);

const conflictNotice = (fact) => ({
  id: 'inherited_config_conflict',
  params: { conflict: fact.id, part: fact.part, scope: fact.scope, confidence: fact.confidence, ...(fact.value ? { value: fact.value } : {}) },
});

const factKey = (fact) => `${fact.id}|${fact.part}|${fact.scope}|${fact.value ?? ''}`;

// WHY: a slot refines one fact of its id, so another fact of the same id, such as a K6 of another scope or a K8 of another action kind, stays a notice.
const unrefinedNotices = (input, outcome) => {
  const refined = outcome?.part ? factKey(outcome.part) : null;
  const facts = [...(preflightOf(input)?.conflicts ?? []), ...runConflictsOf(input)].filter((fact) => fact?.failureClass && factKey(fact) !== refined);
  const keys = facts.map(factKey);
  return facts.filter((_, at) => keys.indexOf(keys[at]) === at).map(conflictNotice);
};

const recordOf = (input) => preflightOf(input)?.record ?? null;

const candidatesOf = (parts, label) => parts.map((part) => ({ part: label, scope: part.scope, fileLabel: part.fileLabel ?? null }));

const schemaNotices = (input, outcome) => {
  const { parts, count } = ruleFiles(recordOf(input));
  return outcome?.failureClass === 'schema_invalid' && count > 0 ? [{ id: 'schema_rule_files', params: { count }, candidates: candidatesOf(parts, 'rule files') }] : [];
};

const hookCandidateNotices = (input, outcome) => {
  const runFacts = input?.runFacts;
  if (!END_SIGNAL_CLASSES.has(outcome?.failureClass) || runFacts?.promptSent !== true || !failedEndSignal(runFacts)) return [];
  const files = hooksFilesFor(recordOf(input), 'PreInvocation');
  return files.length > 0 ? [{ id: 'hook_error_candidates', params: { count: files.length }, candidates: candidatesOf(files, 'hooks') }] : [];
};

const symptomNotices = (input) =>
  runConflictsOf(input)
    .filter((fact) => fact?.id === 'K10' && NOTICE_IDS.includes(fact.symptom))
    .map((fact) => ({ id: fact.symptom, params: { part: fact.part, scope: fact.scope } }));

const digestNotices = (input) => {
  const before = input?.jobFacts?.predecessorDigest;
  const now = recordOf(input)?.digest;
  return typeof before === 'string' && typeof now === 'string' && before !== now ? [{ id: 'inherited_config_changed' }] : [];
};

/**
 * Lists the notices that this module adds to a classification. A notice never changes the job state.
 *
 * A conflict fact that no reached rule refines becomes an `inherited_config_conflict` notice. A
 * schema failure names the rule files as candidates, and a failed end signal without a recorded
 * hook-error signature names the PreInvocation hooks files as candidates. The K10 facts and a changed
 * inheritance digest add their notices. The function runs for every job of every kind, so it reads
 * every field as optional.
 *
 * @param {string} kind - The job kind of the table.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
export const notices = (kind, input, outcome) => [
  ...unrefinedNotices(input, outcome),
  ...schemaNotices(input, outcome),
  ...hookCandidateNotices(input, outcome),
  ...symptomNotices(input),
  ...digestNotices(input),
];
