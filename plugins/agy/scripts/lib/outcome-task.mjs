// SPDX-License-Identifier: Apache-2.0
/** @file Answers the task rule slots and decides task job states, without effects. */

import { isSandboxedCommand } from './agy-tools.mjs';
import { permissionNotices } from './outcome-notices.mjs';
import { byCodeUnits, changedPaths, isWriteStep, overlapPaths, reachedOrOpen } from './task-result.mjs';

/**
 * One tool step of the run with the census marks of the task worker.
 *
 * The fields of the codec's tool step keep their names. The worker resolves the path against the
 * real workspace root and adds the outside and fan-out marks.
 *
 * @typedef {object} CensusStep
 * @property {number | null} stepIndex - The index of the step in the run.
 * @property {string} name - The tool name of the step.
 * @property {import('./agy-tools.mjs').ToolClass} toolClass - The class of the tool.
 * @property {string} lastState - The last state of the step: active, done, error or other.
 * @property {boolean} open - Whether the step never reached DONE or ERROR.
 * @property {string | null} path - The path that the step names: relative to the workspace root with `/` separators when inside, else the absolute real path; null when the tool names no path.
 * @property {boolean} outside - Whether the path lies outside the workspace root.
 * @property {boolean} fanOut - Whether the step starts an agy subagent: a fan-out tool or a step that reports a subagent.
 */

/**
 * The tool census of a task run: its steps and its subagents, with their marks.
 *
 * @typedef {object} Census
 * @property {CensusStep[]} steps - Every tool step of the run.
 * @property {{stepIndex: number | null, type: string | null, role: string | null, workspaces: {uri: string, outside: boolean}[]}[]} subagents - Every agy subagent with the outside mark of each workspace URI.
 */

/**
 * The task facts that the task slots and notices read from `ClassifyInput.jobFacts`.
 *
 * An applied write is a write step inside the workspace root that reached DONE. Output means
 * response text or an applied write.
 *
 * @typedef {object} TaskJobFacts
 * @property {boolean} cancelRequested - Whether `cancel.json` exists.
 * @property {{failureClass: string, message: string}} [preparation] - The failure before any agy process.
 * @property {Census | null} [census] - The tool census of the run; null when the codec delivered no tool steps.
 * @property {import('./task-result.mjs').WriteDigests} [writes] - The post-write digests of a write task and the digests after containment.
 * @property {import('./task-result.mjs').TaskDrift} [drift] - The drift notes of the job.
 * @property {string[]} [changedPaths] - The sorted paths from the comparison in verification.
 * @property {import('./state-containment.mjs').LedgerEntry[]} [ledger] - The descendant ledger of the run.
 */

/** Whether the outcome dispatcher applies the slots of this module; the owning package sets it once the slots are implemented. */
export const ACTIVE = true;

/** The rule slots that this module answers, as the rule tables of `outcome.mjs` name them. */
export const SLOTS = Object.freeze(['1', '2:conversation_not_found', '3:profile_unconfirmed', '4', '4a', '5', '9', '10', '11', '12', '13', '14']);

// WHY: a tool name reaches a notice only when it has the form of a canonical agy tool name.
const CHECKED_TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
// WHY: a version reaches a notice only when it has the form of a version label.
const CHECKED_VERSION = /^\d[\dA-Za-z.+-]{0,31}$/;

const isReadOnly = (input) => input.request?.profile === 'task-read-only';
const isWrite = (input) => input.request?.profile === 'task-write';
const sandboxedCommand = (input, step) => isSandboxedCommand(step, input.runFacts?.agyVersion, input.jobFacts?.commandMode);
const stepsOf = (input) => input.jobFacts?.census?.steps ?? null;
const responseOf = (facts) => facts?.responseText ?? facts?.response ?? '';
const hasResponse = (facts) => responseOf(facts).trim() !== '';
const appliedWrite = (input) => (stepsOf(input) ?? []).some((step) => isWriteStep(step) && step.lastState === 'done' && !step.outside);
const hasOutput = (input) => hasResponse(input.runFacts) || appliedWrite(input);
const liveSteps = (input, predicate) => (stepsOf(input) ?? []).filter((step) => reachedOrOpen(step) && predicate(step));
// WHY: a web failure can be an ordinary fetch error, so the task uses the codec's denial evidence.
const denialsOf = (input, kind) => (input.runFacts?.denials ?? []).filter((denial) => denial.kind === kind);
const failedWith = (failureClass) => ({ failureClass, state: 'failed' });

const queueWaitExceeded = (input) => {
  const wait = input.supervisionFacts?.leaseWait;
  return Boolean(wait?.exceeded && wait.bound === 'queue');
};

/**
 * Tells whether a run of a read-only task fails closed: it ran but its census is missing, so no effect step can be ruled out.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {boolean} True when the census is missing for a run.
 */
const censusMissing = (input) => input.runFacts !== null && stepsOf(input) === null;

const SLOT_RULES = Object.freeze({
  1: (input) =>
    input.runFacts === null && !input.jobFacts?.cancelRequested && (input.jobFacts?.preparation || queueWaitExceeded(input))
      ? failedWith(input.jobFacts?.preparation?.failureClass ?? 'preparation_failed')
      : null,
  '2:conversation_not_found': (input) => {
    const facts = input.runFacts;
    const beforePrompt = facts?.promptSent === false && !facts.pluginStop;
    return input.request?.followUp && beforePrompt && facts.conversationNotFound === true ? failedWith('conversation_not_found') : null;
  },
  '3:profile_unconfirmed': (input) => {
    const facts = input.runFacts;
    return facts?.pluginStop && facts.promptSent !== true ? failedWith('profile_unconfirmed') : null;
  },
  4: (input) => {
    if (!isReadOnly(input) || input.runFacts === null) return null;
    const violated = censusMissing(input) || liveSteps(input, (step) => step.toolClass === 'effect' && !sandboxedCommand(input, step)).length > 0;
    return violated ? failedWith('read_only_violation') : null;
  },
  '4a': (input) =>
    isReadOnly(input) && liveSteps(input, (step) => step.toolClass === 'read' && step.outside).length > 0 ? failedWith('outside_read') : null,
  5: (input) =>
    isReadOnly(input) && liveSteps(input, (step) => step.toolClass === 'fanout' || step.fanOut).length > 0 ? failedWith('fanout_unverified') : null,
  9: (input) => (denialsOf(input, 'approval_unavailable').length > 0 ? { failureClass: 'soft_denied' } : null),
  10: (input) => (denialsOf(input, 'deny_rule').length > 0 ? { failureClass: 'soft_denied' } : null),
  11: (input) => (isWrite(input) && liveSteps(input, (step) => isWriteStep(step) && step.outside).length > 0 ? { failureClass: 'outside_write' } : null),
  12: (input) => (input.runFacts?.resultStatus === 'success' && !hasResponse(input.runFacts) ? { failureClass: 'empty_response' } : null),
  13: (input) =>
    isReadOnly(input) && liveSteps(input, (step) => step.toolClass === 'unknown' && !step.fanOut).length > 0
      ? { failureClass: 'unclassified_tool', state: 'degraded' }
      : null,
  14: (input) => {
    const facts = input.runFacts;
    const clean =
      facts?.exit.code === 0 &&
      !facts.exit.signal &&
      !facts.exit.spawnError &&
      !facts.agyError &&
      !facts.pluginStop &&
      facts.resultStatus === 'success' &&
      facts.finishedReason === null &&
      facts.denials.length === 0 &&
      hasResponse(facts);
    return clean ? { failureClass: null, state: 'completed' } : null;
  },
});

/**
 * Answers one rule slot for a finished job.
 *
 * Slot 1 is a job without an agy run and without a cancel record that failed its preparation or
 * its lease waits. Slots 4, 4a, 5 and 13 apply to `task-read-only` only, slot 11 to `task-write`
 * only. Slots 4, 4a and 5 also answer under a cancel, so the dispatcher can list them as
 * qualifications. A read-only run without a census fails closed at slot 4. A match of slots 9 to
 * 12 leaves the job state to `stateFor`, because it depends on the output of the run.
 *
 * @param {string} kind - The job kind of the table: review, gate, task or seed.
 * @param {string} slot - One of `SLOTS`.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job; `jobFacts` holds the `TaskJobFacts`.
 * @returns {import('./outcome.mjs').SlotMatch | null} The match, or null when the slot does not apply.
 */
export const matchSlot = (kind, slot, input) => (kind === 'task' && Object.hasOwn(SLOT_RULES, slot) ? SLOT_RULES[slot](input) : null);

const notice = (id, params) => Object.freeze(params ? { id, params: Object.freeze(params) } : { id });

const checkedNames = (steps) =>
  [...new Set(steps.map((step) => step.name).filter((name) => CHECKED_TOOL_NAME.test(name ?? '')))].toSorted(byCodeUnits).join(', ');

/**
 * Lists the census notices of a write task: outside reads, unknown tools, fan-out and an outside write that a rule ahead of rule 11 hid.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
const writeTaskNotices = (input, outcome) => {
  if (!isWrite(input)) return [];
  const outsideReads = liveSteps(input, (step) => step.toolClass === 'read' && step.outside);
  const unknownTools = liveSteps(input, (step) => step.toolClass === 'unknown' && !step.fanOut);
  const fanOut = liveSteps(input, (step) => step.toolClass === 'fanout' || step.fanOut);
  const outsideWrites = liveSteps(input, (step) => isWriteStep(step) && step.outside);
  return [
    ...(outsideReads.length > 0 ? [notice('outside_read', { count: outsideReads.length })] : []),
    ...(unknownTools.length > 0 ? [notice('unknown_tool', { count: unknownTools.length, tools: checkedNames(unknownTools) })] : []),
    ...(fanOut.length > 0 ? [notice('fanout', { count: fanOut.length })] : []),
    ...(outsideWrites.length > 0 && outcome.failureClass !== 'outside_write' ? [notice('outside_write', { count: outsideWrites.length })] : []),
  ];
};

/**
 * Lists the attribution notices: overlaps, other changes and a missing drift record.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
const attributionNotices = (input) => {
  const jobFacts = input.jobFacts ?? {};
  const overlaps = jobFacts.writes ? overlapPaths(jobFacts.writes) : [];
  const drift = jobFacts.drift ?? null;
  const written = new Set((stepsOf(input) ?? []).filter((step) => isWriteStep(step) && step.lastState === 'done').map((step) => step.path));
  const others = (jobFacts.changedPaths ?? changedPaths(drift)).filter((path) => !written.has(path));
  return [
    ...(overlaps.length > 0 ? [notice('overlaps', { count: overlaps.length })] : []),
    ...(others.length > 0 ? [notice('other_changes', { count: others.length })] : []),
    ...(!drift?.before || !drift?.after ? [notice('drift_unavailable')] : []),
  ];
};

/**
 * Lists the conversation notices: the resume notice, a changed agy version and a second driver.
 *
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
const conversationNotices = (input) => {
  const facts = input.runFacts;
  const before = input.request?.followUp?.agyVersion ?? null;
  const after = facts.agyVersion ?? null;
  const versionsChecked = CHECKED_VERSION.test(before ?? '') && CHECKED_VERSION.test(after ?? '');
  return [
    ...(facts.resumeNotice ? [notice('resume_notice')] : []),
    ...(versionsChecked && before !== after ? [notice('version_changed', { before, after })] : []),
    ...(facts.secondDriverAdvisory ? [notice('second_driver')] : []),
  ];
};

const unreadOutputNotices = ({ decodeFailures = 0, unknownEvents = 0, unknownStderrLines = 0 }) =>
  Object.entries({ decode_failures: decodeFailures, unknown_events: unknownEvents, unknown_stderr_lines: unknownStderrLines })
    .filter(([, count]) => count > 0)
    .map(([id, count]) => notice(id, { count }));

/**
 * Lists the notices that this module adds to a classification. A notice never changes the job state.
 *
 * The notices cover output of agy that the plugin could not read, outside reads, unknown tools and fan-out in write tasks, a hidden outside
 * write, overlaps, other changes, a missing drift record or census, the resume notice, an agy
 * version that differs from the predecessor's, a second-driver advisory and the permission decision.
 *
 * @param {string} kind - The job kind of the table.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @param {import('./outcome.mjs').Outcome} outcome - The decided outcome.
 * @returns {import('./outcome.mjs').Notice[]} The notices.
 */
export const notices = (kind, input, outcome) => {
  if (kind !== 'task') return [];
  const permission = permissionNotices(input, isReadOnly(input));
  if (input.runFacts === null) return permission;
  const commandErrors = isReadOnly(input)
    ? (input.runFacts.otherToolErrors ?? []).filter(({ tool }) => sandboxedCommand(input, { name: tool }))
    : [];
  return [
    ...(censusMissing(input) ? [notice('census_unavailable')] : []),
    ...writeTaskNotices(input, outcome),
    ...attributionNotices(input),
    ...conversationNotices(input),
    ...unreadOutputNotices(input.runFacts),
    ...(commandErrors.length > 0 ? [notice('other_tool_error', { tool: commandErrors[0].tool, count: commandErrors.length })] : []),
    ...permission,
  ];
};

const STATE_RULES = Object.freeze({
  6: () => 'cancelled',
  7: (input) => (hasOutput(input) ? 'partial' : 'failed'),
  8: (input) => (hasOutput(input) ? 'partial' : 'failed'),
  9: (input) => (hasOutput(input) ? 'partial' : 'failed'),
  10: (input) => (hasOutput(input) ? 'degraded' : 'failed'),
  11: (input) => (hasOutput(input) ? 'degraded' : 'failed'),
  12: (input) => (appliedWrite(input) ? 'degraded' : 'failed'),
  13: () => 'degraded',
  14: () => 'completed',
});

/**
 * Decides the job state of a slot match that leaves the state open, by the state column of this kind's rules.
 *
 * The rule number before the colon of the slot names the column, so the refinements of other
 * modules take the state of the rule that they refine. A supervision stop, a failed end signal or
 * an approval denial yields partial with output and failed otherwise. A deny-rule denial or an
 * outside write yields degraded with output. An empty response yields degraded with an applied
 * write. Every match before the prompt and every other open match fails.
 *
 * @param {string} slot - The deciding slot, of any module of the task table.
 * @param {import('./outcome.mjs').SlotMatch} match - The match of the slot.
 * @param {import('./outcome.mjs').ClassifyInput} input - The facts of the job.
 * @returns {import('./outcome.mjs').Outcome['state']} The job state.
 */
export const stateFor = (slot, match, input) => {
  const rule = slot.split(':')[0];
  return Object.hasOwn(STATE_RULES, rule) ? STATE_RULES[rule](input) : 'failed';
};
