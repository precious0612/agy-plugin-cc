// SPDX-License-Identifier: Apache-2.0
/** @file Builds the stored result of a rescue job from the facts that its worker collected, without effects. */

/**
 * One post-write digest, a line of `workspaces/<key>/jobs/<job id>/writes.ndjson`.
 *
 * The worker of a write task appends the line right after the DONE event of a write step. It reads
 * the written file without following links, and only inside the workspace root.
 *
 * @typedef {object} WriteRecord
 * @property {string} path - The path that the DONE write step names, resolved against the workspace root: relative to it with `/` separators when inside, else the absolute real path.
 * @property {string | null} digest - The SHA-256 of the file content in hex, or null when no regular file inside the workspace could be read without following links.
 * @property {number} stepIndex - The index of the write step in the run.
 * @property {string} at - The time of the digest, ISO 8601 in UTC.
 */

/**
 * The post-write digests of a write task with the digests that the worker takes again after containment.
 *
 * @typedef {object} WriteDigests
 * @property {WriteRecord[]} records - The lines of `writes.ndjson`, in step order.
 * @property {Record<string, string | null>} final - The digest of each written inside path after containment.
 */

/**
 * The result of a rescue job, under the key `task` of `result.json`.
 *
 * @typedef {object} TaskResult
 * @property {string | null} response - The result response, or the streamed response text when no result line arrived.
 * @property {string | null} conversationId - The agy conversation id.
 * @property {string} agyVersion - The agy version of the run, or unknown.
 * @property {{path: string, outside: boolean}[]} written - The files written by agy: the paths of DONE write steps; `outside` marks a path outside the workspace root.
 * @property {string[]} overlaps - The written paths whose digest after containment differs from the post-write digest.
 * @property {string[]} otherChanges - The workspace paths that changed between the drift records and that no DONE write step names.
 * @property {{tool: string | null, target: string | null, allowRule: string | null}[]} denials - Each denied action with the allow rule that the stderr notice names.
 * @property {{type: string | null, role: string | null, workspaces: {uri: string, outside: boolean}[]}[]} subagents - Each agy subagent with its workspace URIs.
 * @property {WriteRecord[]} digests - The post-write digests.
 * @property {{before: import('./git.mjs').DriftRecord | null, after: import('./git.mjs').DriftRecord | null}} drift - The drift records before agy starts and after containment.
 * @property {import('./state-containment.mjs').LedgerEntry[]} ledger - The descendant ledger of the run.
 */

/** The digests of a run without write steps. */
export const NO_WRITES = Object.freeze({ records: Object.freeze([]), final: Object.freeze({}) });

const NO_DRIFT = Object.freeze({ before: null, after: null });

const unique = (values) => [...new Set(values)];

/**
 * Orders two strings by their UTF-16 code units, so one set of paths lists identically on every host.
 *
 * @param {string} left - The first string.
 * @param {string} right - The second string.
 * @returns {number} A negative number, zero or a positive number, as `Array.prototype.sort` reads it.
 */
export const byCodeUnits = (left, right) => (left < right ? -1 : Number(left > right));

/**
 * Tells whether a census step is a write step: an effect step whose tool names a path.
 *
 * @param {import('./outcome-task.mjs').CensusStep} step - The census step.
 * @returns {boolean} True for a write step.
 */
export const isWriteStep = (step) => step.toolClass === 'effect' && typeof step.path === 'string';

/**
 * Tells whether a census step reached DONE or stayed open, the two states in which its effect counts.
 *
 * @param {import('./outcome-task.mjs').CensusStep} step - The census step.
 * @returns {boolean} True when the step reached DONE or stayed open.
 */
export const reachedOrOpen = (step) => step.lastState === 'done' || step.open === true;

/**
 * Lists the files written by agy: the paths of DONE write steps, each once, in step order.
 *
 * @param {import('./outcome-task.mjs').CensusStep[]} steps - The census steps of the run.
 * @returns {{path: string, outside: boolean}[]} The written paths with their outside marks.
 */
export const writtenPaths = (steps) => {
  const done = steps.filter((step) => isWriteStep(step) && step.lastState === 'done');
  return unique(done.map((step) => step.path)).map((path) => ({ path, outside: done.some((step) => step.path === path && step.outside === true) }));
};

/**
 * Lists the written paths that another writer changed after agy wrote them.
 *
 * A path counts when its digest after containment differs from its newest post-write digest. A
 * path without a second digest does not count.
 *
 * @param {WriteDigests} writes - The post-write digests and the digests after containment.
 * @returns {string[]} The overlapping paths, in the order of their first write.
 */
export const overlapPaths = (writes) =>
  unique(writes.records.map((record) => record.path)).filter((path) => {
    if (!Object.hasOwn(writes.final, path)) return false;
    const newest = writes.records.findLast((record) => record.path === path);
    return newest.digest !== writes.final[path];
  });

const entryMap = (fingerprint) =>
  new Map((fingerprint?.entries ?? []).map((entry) => [entry.path, `${entry.type}:${entry.size}:${entry.mtimeMs}`]));

const entryType = (fingerprint, path) => fingerprint?.entries?.find((entry) => entry.path === path)?.type;

/**
 * Lists the paths whose fingerprint entry differs between two drift records.
 *
 * A folder whose listing stays a folder never counts, because its time changes with every file it
 * holds. When a budget cut either listing, only paths listed on both sides count, because a path
 * beyond the budget is no evidence of an addition or a removal.
 *
 * @param {import('./git.mjs').DriftRecord} before - The drift record before agy starts.
 * @param {import('./git.mjs').DriftRecord} after - The drift record after containment.
 * @returns {string[]} The changed paths.
 */
const fingerprintChanges = (before, after) => {
  const left = entryMap(before.fingerprint);
  const right = entryMap(after.fingerprint);
  const partial = Boolean(before.fingerprint?.partial || after.fingerprint?.partial);
  const bothFolders = (path) => entryType(before.fingerprint, path) === 'dir' && entryType(after.fingerprint, path) === 'dir';
  return unique([...left.keys(), ...right.keys()]).filter((path) => {
    if (partial && !(left.has(path) && right.has(path))) return false;
    return left.get(path) !== right.get(path) && !bothFolders(path);
  });
};

const statusMap = (record) => new Map((record.status ?? []).map((entry) => [entry.path, entry.code]));

/**
 * Lists the workspace paths that changed between two drift records: fingerprint changes and status changes.
 *
 * @param {{before: import('./git.mjs').DriftRecord | null, after: import('./git.mjs').DriftRecord | null}} drift - The drift records of the job.
 * @returns {string[]} The changed paths, sorted; empty when either record is missing.
 */
export const changedPaths = (drift) => {
  if (!drift?.before || !drift?.after) return [];
  const left = statusMap(drift.before);
  const right = statusMap(drift.after);
  const statusChanges = unique([...left.keys(), ...right.keys()]).filter((path) => left.get(path) !== right.get(path));
  return unique([...fingerprintChanges(drift.before, drift.after), ...statusChanges]).toSorted(byCodeUnits);
};

/**
 * Merges the denial evidence of steps, `denied_actions` and stderr notices into one entry per denied action.
 *
 * A step denial names its tool and the path of its step. Evidence without a step joins the first
 * entry of its tool, or of any tool when it names none, and adds the allow rule that it names.
 *
 * @param {import('./agy-events.mjs').RunFacts['denials']} denials - The denial evidence of the run.
 * @param {import('./outcome-task.mjs').CensusStep[]} steps - The census steps of the run.
 * @returns {TaskResult['denials']} The denied actions.
 */
const denialEntries = (denials, steps) => {
  const pathOf = (index) => steps.find((step) => step.stepIndex === index)?.path ?? null;
  const stepEntries = denials
    .filter((denial) => denial.source === 'step')
    .map((denial) => ({ tool: denial.tool ?? null, target: pathOf(denial.stepIndex ?? null), allowRule: denial.allowRule ?? null }))
    .filter((entry, at, all) => all.findIndex((other) => other.tool === entry.tool && other.target === entry.target) === at);
  return denials
    .filter((denial) => denial.source !== 'step')
    .reduce((entries, denial) => {
      const tool = denial.tool ?? null;
      const at = entries.findIndex((entry) => tool === null || entry.tool === tool);
      if (at < 0) return [...entries, { tool, target: null, allowRule: denial.allowRule ?? null }];
      return entries.map((entry, index) => (index === at && entry.allowRule === null ? { ...entry, allowRule: denial.allowRule ?? null } : entry));
    }, stepEntries);
};

const subagentEntries = (subagents) =>
  subagents.map((subagent) => ({
    type: subagent.type ?? null,
    role: subagent.role ?? null,
    // WHY: a URI without a census mark has an unknown place, and drift and attribution cover only the workspace root.
    workspaces: (subagent.workspaces ?? []).map((workspace) => (typeof workspace === 'string' ? { uri: workspace, outside: true } : workspace)),
  }));

/**
 * Builds the result of a rescue job.
 *
 * The run facts carry the census marks: each tool step names its resolved path and its outside
 * mark, and each subagent workspace its outside mark. A read-only task has no write step, so its
 * drift shows only as other changes. Drift never fails a task.
 *
 * @param {import('./agy-events.mjs').RunFacts} runFacts - The facts of the run, tool steps with their census marks included.
 * @param {import('./state-containment.mjs').LedgerEntry[]} ledger - The descendant ledger of the run.
 * @param {WriteDigests} writes - The post-write digests and the digests after containment; empty for a read-only task.
 * @param {{before: import('./git.mjs').DriftRecord | null, after: import('./git.mjs').DriftRecord | null}} drift - The drift records of the job.
 * @returns {TaskResult} The task result.
 */
export const buildTaskResult = (runFacts, ledger, writes = NO_WRITES, drift = NO_DRIFT) => {
  const steps = runFacts.toolSteps ?? [];
  const written = writtenPaths(steps);
  const named = new Set(written.map((entry) => entry.path));
  return Object.freeze({
    response: runFacts.responseText ?? runFacts.response ?? null,
    conversationId: runFacts.conversationId ?? null,
    agyVersion: runFacts.agyVersion ?? 'unknown',
    written,
    overlaps: overlapPaths(writes),
    otherChanges: changedPaths(drift).filter((path) => !named.has(path)),
    denials: denialEntries(runFacts.denials ?? [], steps),
    subagents: subagentEntries(runFacts.subagents ?? []),
    digests: writes.records,
    drift,
    ledger: ledger ?? [],
  });
};
