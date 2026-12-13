// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Resolves the review target, its size estimate and its input mode from git facts, without effects. */

/**
 * The resolved target of one review job.
 *
 * Ref names and paths are repository text, so a rendering shows them only inside a data block or a delegate block.
 * `label` is plugin text and is the only field that a prompt shows outside the data block.
 *
 * @typedef {object} ReviewTarget
 * @property {'working-tree' | 'branch' | 'gate-window'} kind - What the review reads: the working tree, the commits of the branch, or the gate window.
 * @property {'auto' | 'working-tree' | 'branch' | null} scope - The scope that the request named, or null for a gate window.
 * @property {string | null} base - The base ref as the user gave it, or null without `--base`.
 * @property {string | null} baseRef - The base ref that a branch target compares against: the `--base` value or the detected default branch; null for the other kinds.
 * @property {string | null} head - The pinned HEAD commit id, or null on an unborn branch.
 * @property {string | null} mergeBase - The pinned merge-base commit id of a branch target, or the base commit of a gate window; null for a working tree.
 * @property {string[] | null} paths - The window paths of a gate window, or null for the other kinds.
 * @property {string} label - The plugin text that names the target in the prompt and the rendering.
 * @property {boolean} empty - Whether the target holds no change to review.
 */

/**
 * The size estimate of a review target and the wait-or-background recommendation.
 *
 * The estimate holds counts and plugin text only: no path, no ref name and no file content.
 *
 * @typedef {object} Estimate
 * @property {ReviewTarget['kind']} kind - The kind of the resolved target.
 * @property {boolean} empty - Whether the target holds nothing to review.
 * @property {{changed: number, staged: number, unstaged: number, untracked: number}} files - The file counts of the target.
 * @property {{added: number, removed: number}} lines - The line counts of the target diff.
 * @property {'inline' | 'context'} inputMode - Whether the git context fits the inline limits.
 * @property {'wait' | 'background'} recommendation - Wait for at most 2 changed files in inline mode, background otherwise.
 * @property {{hooksFiles: number, mcpConfigFiles: number, pluginManifests: number, pluginFolders: number, agentFiles: number} | null} loadDisclosure - The counts of repository customization files by name, or null while the counts are pending.
 */

/**
 * The input plan of one review: the input mode, its limits and the parts that the prompt or the context folder carries.
 *
 * @typedef {object} InputPlan
 * @property {'inline' | 'context'} mode - Inline when at most 2 changed files and at most 256 KiB of diff, context-file mode otherwise.
 * @property {{inlineFiles: number, inlineDiffBytes: number, untrackedFileBytes: number, inlineBudgetBytes: number, perPatchBytes: number, perReviewBytes: number}} limits - The inline limits, the inline budget and the context budget that apply.
 * @property {{path: string, source: 'staged' | 'unstaged' | 'branch' | 'window', range: string | null}[]} patches - One entry per changed path that gets its own patch in context-file mode; empty in inline mode.
 * @property {{path: string, bytes: number}[]} inlineUntracked - The untracked text files that the prompt carries inline.
 * @property {{path: string, reason: string}[]} skipped - The untracked entries that stay out of the inline text, with their reason, such as binary, folder, special, link, oversized or budget.
 * @property {string[]} [knownPaths] - The repository and diff paths that the location check of the review result accepts.
 */

/**
 * The inline limits, the inline budget and the context budget of a review.
 *
 * The inline limits keep the reference values; the budgets are provisional.
 */
export const DEFAULT_LIMITS = Object.freeze({
  inlineFiles: 2,
  inlineDiffBytes: 256 * 1024,
  untrackedFileBytes: 24 * 1024,
  inlineBudgetBytes: 256 * 1024,
  perPatchBytes: 1024 * 1024,
  perReviewBytes: 64 * 1024 * 1024,
});

/** The scopes that the review commands accept. */
export const SCOPES = Object.freeze(['auto', 'working-tree', 'branch']);

const LABELS = Object.freeze({
  'working-tree': 'working tree diff',
  branch: 'branch diff against the base ref',
  'gate-window': 'the changes of the last turn',
});

const usageError = (message) => ({ ok: false, error: { type: 'usage_error', message } });

/**
 * Tells whether a request needs the branch facts: the default branch, the merge base and the branch diff.
 *
 * `--base` and `--scope branch` always need them. Scope `auto` needs them only for a clean working tree.
 *
 * @param {{code: string, path: string}[]} status - The entries of the read-only status.
 * @param {{scope?: string, base?: string | null}} flags - The scope and base of the request.
 * @returns {boolean} True when the target is a branch diff.
 */
export const needsBranch = (status, flags) => {
  if (flags.base) return true;
  const scope = flags.scope ?? 'auto';
  if (scope === 'branch') return true;
  if (scope === 'working-tree') return false;
  return status.length === 0;
};

/**
 * Builds the ReviewTarget record of one target kind.
 *
 * Kind `gate-window` maps the gate window of a Stop to a target whose base is the window's base
 * commit and whose paths are the window paths.
 *
 * @param {ReviewTarget['kind']} kind - The target kind.
 * @param {import('./gate-window.mjs').GateWindow | {scope: ReviewTarget['scope'], base: string | null, baseRef?: string | null, head: string | null, mergeBase: string | null, empty: boolean}} input - The gate window for kind `gate-window`, otherwise the resolved scope, base, base ref and pinned commits.
 * @returns {ReviewTarget} The target.
 */
export const target = (kind, input) => {
  if (kind === 'gate-window') {
    const paths = (input.paths ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.path));
    return { kind, scope: null, base: null, baseRef: null, head: input.head ?? null, mergeBase: input.baseCommit ?? null, paths, label: LABELS[kind], empty: paths.length === 0 };
  }
  return {
    kind,
    scope: input.scope ?? null,
    base: input.base ?? null,
    baseRef: kind === 'branch' ? input.baseRef ?? input.base ?? null : null,
    head: input.head ?? null,
    mergeBase: kind === 'branch' ? input.mergeBase ?? null : null,
    paths: null,
    label: LABELS[kind],
    empty: Boolean(input.empty),
  };
};

const fromBranch = (change) => change.source === 'branch' || change.source === 'window';
const fromTree = (change) => change.source === 'staged' || change.source === 'unstaged';
const branchChanges = (facts) => facts.changes.filter(fromBranch);
const treeChanges = (facts) => facts.changes.filter(fromTree);

const isEmpty = (facts, kind) =>
  kind === 'branch' ? branchChanges(facts).length === 0 : facts.status.length === 0 && treeChanges(facts).length === 0 && facts.untracked.length === 0;

/**
 * Resolves the scope and the base of a review request against the git facts of the repository.
 *
 * Scope `auto` takes the working tree when a staged, unstaged or untracked file exists and the
 * branch diff against the default branch otherwise. `--base` takes the branch diff from the merge
 * base of HEAD and the ref. A base that starts with `-`, an unknown scope and a missing default
 * branch are usage errors.
 *
 * @param {import('./git.mjs').GitFacts} facts - The git facts that the launcher collected.
 * @param {{scope?: string, base?: string}} flags - The validated `--scope` and `--base` values of the request.
 * @returns {{ok: true, target: ReviewTarget} | {ok: false, error: import('./handlers/cli-contract.mjs').CommandError}} The resolved target, or the usage error.
 */
export const resolveReviewTarget = (facts, flags) => {
  const scope = flags.scope ?? 'auto';
  const base = flags.base ?? null;
  if (!SCOPES.includes(scope)) return usageError('Unsupported review scope. Use one of: auto, working-tree, branch, or pass --base <ref>.');
  if (base !== null && (base === '' || base.startsWith('-'))) return usageError('--base needs a ref that does not start with a dash.');
  if (!needsBranch(facts.status, { scope, base })) {
    return { ok: true, target: target('working-tree', { scope, base: null, head: facts.head, mergeBase: null, empty: isEmpty(facts, 'working-tree') }) };
  }
  if (base === null && !facts.defaultBranch) {
    return usageError('Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.');
  }
  if (!facts.head) return usageError('The current branch has no commit yet. Use --scope working-tree.');
  if (!facts.mergeBase) return usageError('The base ref has no merge base with HEAD. Pass another --base <ref> or use --scope working-tree.');
  return { ok: true, target: target('branch', { scope, base, baseRef: base ?? facts.defaultBranch, head: facts.head, mergeBase: facts.mergeBase, empty: isEmpty(facts, 'branch') }) };
};

const factsKind = (facts) => facts.kind ?? (branchChanges(facts).length > 0 ? 'branch' : 'working-tree');

const lineCounts = (changes) => ({
  added: changes.reduce((sum, change) => sum + (change.added ?? 0), 0),
  removed: changes.reduce((sum, change) => sum + (change.removed ?? 0), 0),
});

// WHY: the counts follow the rename-aware listing, so a rename counts once by its new name, while the patch list keeps both paths.
const countedNames = (facts) => facts.changedNames ?? facts.changes;

const fileCounts = (facts, kind) => {
  if (kind !== 'working-tree') {
    return { changed: new Set(countedNames(facts).filter(fromBranch).map((change) => change.path)).size, staged: 0, unstaged: 0, untracked: 0 };
  }
  const changes = countedNames(facts).filter(fromTree);
  const paths = new Set([...changes.map((change) => change.path), ...facts.untracked.map((entry) => entry.path)]);
  return {
    changed: paths.size,
    staged: changes.filter((change) => change.source === 'staged').length,
    unstaged: changes.filter((change) => change.source === 'unstaged').length,
    untracked: facts.untracked.length,
  };
};

/**
 * Computes the size estimate of a resolved target and the recommendation of the review question.
 *
 * @param {import('./git.mjs').GitFacts} facts - The git facts of the resolved target.
 * @param {Estimate['loadDisclosure']} counts - The load disclosure counts, or null when their time bound ran out.
 * @param {InputPlan['limits']} [limits] - The inline limits; the defaults when absent.
 * @returns {Estimate} The estimate.
 */
export const estimate = (facts, counts, limits = DEFAULT_LIMITS) => {
  const kind = factsKind(facts);
  const files = fileCounts(facts, kind);
  const mode = inputMode(facts, limits).mode;
  const empty = files.changed === 0;
  return {
    kind,
    empty,
    files,
    lines: lineCounts(kind === 'working-tree' ? treeChanges(facts) : branchChanges(facts)),
    inputMode: mode,
    recommendation: !empty && mode === 'inline' && files.changed <= limits.inlineFiles ? 'wait' : 'background',
    loadDisclosure: counts ?? null,
  };
};

const TYPE_REASONS = Object.freeze({ dir: 'folder', link: 'link', special: 'special' });

const skipReason = (entry, limits) => {
  if (Object.hasOwn(TYPE_REASONS, entry.type)) return TYPE_REASONS[entry.type];
  return (entry.bytes ?? 0) > limits.untrackedFileBytes ? 'oversized' : null;
};

const untrackedVerdicts = (untracked, limits) => {
  // PERF: the verdicts grow by push in one pass; a copy per entry made the planning quadratic in the count of untracked entries.
  const inline = [];
  const skipped = [];
  let used = 0;
  for (const entry of untracked) {
    const bytes = entry.bytes ?? 0;
    const reason = skipReason(entry, limits) ?? (used + bytes > limits.inlineBudgetBytes ? 'budget' : null);
    if (reason) {
      skipped.push({ path: entry.path, reason });
    } else {
      used += bytes;
      inline.push({ path: entry.path, bytes });
    }
  }
  return { used, inline, skipped };
};

const patchEntries = (facts, kind) => {
  if (kind === 'working-tree') return treeChanges(facts).map((change) => ({ path: change.path, source: change.source, range: null }));
  const range = facts.mergeBase && facts.head ? `${facts.mergeBase}..${facts.head}` : null;
  return branchChanges(facts).map((change) => ({ path: change.path, source: change.source, range }));
};

/**
 * Chooses the input mode of a review and plans its patches, its inline untracked text and its skipped files.
 *
 * The plan is inline when at most `inlineFiles` changed files, untracked files included, and at most
 * `inlineDiffBytes` of diff exist. Untracked text files up to `untrackedFileBytes` go inline in both
 * modes within the inline budget; folders, links, special files, oversized files and files beyond
 * the budget appear as skipped with their reason.
 *
 * Complexity: one pass, O(n) in the count of changed paths and untracked entries.
 *
 * @param {import('./git.mjs').GitFacts} facts - The git facts of the pinned target.
 * @param {InputPlan['limits']} limits - The inline limits, the inline budget and the context budget.
 * @returns {InputPlan} The input plan.
 */
export const inputMode = (facts, limits) => {
  const kind = factsKind(facts);
  const untracked = kind === 'working-tree' ? facts.untracked : [];
  const files = fileCounts(facts, kind).changed;
  const mode = files <= limits.inlineFiles && facts.diffBytes <= limits.inlineDiffBytes ? 'inline' : 'context';
  const verdicts = untrackedVerdicts(untracked, limits);
  const knownPaths = [...new Set([...(facts.fileList ?? []), ...facts.changes.map((change) => change.path)])];
  return {
    mode,
    limits,
    patches: mode === 'context' ? patchEntries(facts, kind) : [],
    inlineUntracked: verdicts.inline,
    skipped: verdicts.skipped,
    knownPaths,
  };
};

const segmentsOf = (path) => path.split('/').filter(Boolean);
const baseName = (path) => segmentsOf(path).at(-1) ?? '';
const CUSTOMIZATION_FOLDERS = new Set(['.agents', '.agent']);

const childOf = (path, folder) => {
  const segments = segmentsOf(path);
  const at = segments.findIndex((segment, index) => CUSTOMIZATION_FOLDERS.has(segment) && segments[index + 1] === folder);
  return at >= 0 && segments.length > at + 2 ? `${segments.slice(0, at + 2).join('/')}/${segments[at + 2]}` : null;
};

/**
 * Counts the repository customization files of a file list by name, without content reads.
 *
 * The counts cover hooks.json files, MCP configuration files, plugin manifests, the plugin folders
 * under `.agents/plugins/` and the agent files under `.agents/agents/`, legacy folder names included.
 *
 * @param {string[]} fileList - The tracked and untracked paths of the repository.
 * @returns {NonNullable<Estimate['loadDisclosure']>} The counts.
 */
export const loadDisclosureCounts = (fileList) => ({
  hooksFiles: fileList.filter((path) => baseName(path) === 'hooks.json').length,
  mcpConfigFiles: fileList.filter((path) => baseName(path) === 'mcp_config.json').length,
  pluginManifests: fileList.filter((path) => baseName(path) === 'plugins.json').length,
  pluginFolders: new Set(fileList.map((path) => childOf(path, 'plugins')).filter(Boolean)).size,
  agentFiles: fileList.filter((path) => childOf(path, 'agents') !== null).length,
});
