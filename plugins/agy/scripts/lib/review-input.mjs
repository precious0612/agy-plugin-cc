// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Builds the nonce-marked data block, the patch index and the collection guidance of a review prompt, without effects. */

/**
 * The data block of a review prompt.
 *
 * Repository text enters the prompt only inside this block. The block ends only at the end line
 * that carries the same nonce, so repository text cannot close it early.
 *
 * @typedef {object} DataBlock
 * @property {string} nonce - The input nonce that the worker drew.
 * @property {string} text - The block text from the begin line to the end line.
 * @property {string[]} sections - The section titles in block order, such as `Git Status` or `Patch Index`.
 * @property {{path: string, bytes: number, added: number | null, removed: number | null}[]} stubs - The patches that a budget replaced with stubs.
 * @property {{path: string, reason: string}[]} skipped - The untracked entries left out of the inline text, with their reason.
 * @property {number} inlineBytes - The bytes of inline untracked text that the block holds.
 */

/**
 * The parts of the context folder that the data block lists, from the manifest of the job.
 *
 * @typedef {object} ContextParts
 * @property {string | null} [contextDir] - The context folder of the job, or null in inline mode.
 * @property {{index: number, path: string, file: string, bytes: number, source?: string}[]} [patches] - The patch index entries.
 * @property {DataBlock['stubs']} [stubs] - The patches that the context budget replaced with stubs.
 * @property {DataBlock['skipped']} [skipped] - The untracked entries left out of the inline text.
 */

/** The first words of the begin line of a data block; the nonce follows them. */
export const BEGIN_DATA = 'BEGIN UNTRUSTED REPOSITORY DATA';
/** The first words of the end line of a data block; the nonce follows them. */
export const END_DATA = 'END UNTRUSTED REPOSITORY DATA';

const ENCODER = new TextEncoder();
const byteLength = (value) => ENCODER.encode(value).length;

const section = (title, body) => ({ title, text: [`## ${title}`, '', body?.trim() ? body.trimEnd() : '(none)', ''].join('\n') });

const statusLine = (entry) => [entry.code, ...(entry.origPath ? [entry.origPath, '->'] : []), entry.path].join(' ');

const untrackedText = (files) =>
  files.map((file) => [`### ${file.path}`, '```', file.text.trimEnd(), '```'].join('\n')).join('\n\n');

const refsText = (facts) =>
  [
    `Base ref: ${facts.baseRef ?? facts.defaultBranch ?? '(none)'}`,
    `Current branch: ${facts.branch ?? '(detached HEAD)'}`,
    `HEAD commit: ${facts.head ?? '(none)'}`,
    `Merge base: ${facts.mergeBase ?? '(none)'}`,
  ].join('\n');

const countsText = (facts) => {
  const sources = ['staged', 'unstaged', 'branch', 'window'];
  const counts = sources
    .map((source) => [source, facts.changes.filter((change) => change.source === source).length])
    .filter(([, count]) => count > 0)
    .map(([source, count]) => `${count} ${source}`);
  return [...counts, `${facts.untracked.length} untracked`].join(', ');
};

const summaryText = (facts, parts) =>
  [
    `Changed paths: ${countsText(facts)}.`,
    ...(parts.contextDir ? [`Context folder: ${parts.contextDir}`] : []),
    '',
    'Git status:',
    facts.status.length > 0 ? facts.status.map(statusLine).join('\n') : '(clean)',
  ].join('\n');

const indexText = (parts) =>
  (parts.patches ?? [])
    .map((entry) => `${entry.file}\t${entry.source ?? 'diff'}\t${entry.bytes} bytes\t${entry.path}`)
    .join('\n');

const stubsText = (stubs, skipped) =>
  [
    ...stubs.map((stub) => `stub: ${stub.path} (${stub.bytes} bytes, +${stub.added ?? '?'} -${stub.removed ?? '?'}); its patch is left out, the file stays readable in the workspace`),
    ...skipped.map((entry) => `skipped: ${entry.path} (${entry.reason})`),
  ].join('\n');

const gateSections = (gate, mode, parts) =>
  gate
    ? [
        section('Gate Window', gate.window),
        mode === 'inline' ? section('Patches', gate.patches) : section('Patch Index', indexText(parts)),
        section('Previous Claude Response', gate.previousResponse),
        section('Earlier Gate Findings', gate.earlierFindings),
      ]
    : [];

const modeSections = (facts, mode, parts, inline) => {
  const untracked = inline?.untracked ?? [];
  if (facts.kind === 'gate-window') return [];
  if (mode === 'context') {
    return [
      section('Summary', summaryText(facts, parts)),
      section('Patch Index', indexText(parts)),
      ...(facts.kind === 'branch' ? [] : [section('Untracked Files', untrackedText(untracked))]),
    ];
  }
  if (facts.kind === 'branch') return [];
  return [
    section('Git Status', facts.status.map(statusLine).join('\n')),
    section('Staged Diff', inline?.stagedDiff ?? ''),
    section('Unstaged Diff', inline?.unstagedDiff ?? ''),
    section('Untracked Files', untrackedText(untracked)),
  ];
};

/**
 * Builds the data block of a review prompt for one input mode.
 *
 * The sections follow one fixed order: the refs of a branch target, the sections of the input
 * mode, the commit log and the diff stat of a branch target, the branch diff of an inline branch
 * target, the gate sections of a gate window, and the stubs and skipped files. Every section of
 * repository text sits between the begin line and the end line that carry the nonce.
 *
 * @param {import('./git.mjs').GitFacts & {kind?: string, baseRef?: string | null, gate?: {window: string, patches: string, previousResponse: string, earlierFindings: string}}} facts - The git facts of the target, with the inline texts in inline mode.
 * @param {'inline' | 'context'} mode - The input mode of the review.
 * @param {string} nonce - The input nonce that the worker drew.
 * @param {ContextParts} [parts] - The context folder, the patch index, the stubs and the skipped files.
 * @returns {DataBlock} The data block.
 */
export const dataBlock = (facts, mode, nonce, parts = {}) => {
  const inline = facts.inline ?? null;
  const stubs = parts.stubs ?? [];
  const skipped = parts.skipped ?? [];
  const branch = facts.kind === 'branch';
  const sections = [
    ...(branch ? [section('Refs', refsText(facts))] : []),
    ...modeSections(facts, mode, parts, inline),
    ...(branch ? [section('Commit Log', facts.branchInfo?.log ?? ''), section('Diff Stat', facts.branchInfo?.stat ?? '')] : []),
    ...(branch && mode === 'inline' ? [section('Branch Diff', inline?.branchDiff ?? '')] : []),
    ...gateSections(facts.gate, mode, parts),
    section('Stubs and Skipped Files', stubsText(stubs, skipped)),
  ];
  const text = [`${BEGIN_DATA} ${nonce}`, ...sections.map((entry) => entry.text), `${END_DATA} ${nonce}`].join('\n');
  return {
    nonce,
    text,
    sections: sections.map((entry) => entry.title),
    stubs,
    skipped,
    inlineBytes: (inline?.untracked ?? []).reduce((sum, file) => sum + byteLength(file.text), 0),
  };
};

/**
 * Wraps one context file in the data markers of the input nonce.
 *
 * @param {string} body - The file content, repository text included.
 * @param {string} nonce - The input nonce that the worker drew.
 * @returns {{head: string, tail: string}} The begin line and the end line, each with its line break.
 */
export const contextMarkers = (body, nonce) => ({ head: `${BEGIN_DATA} ${nonce}\n`, tail: `${body.endsWith('\n') || body === '' ? '' : '\n'}${END_DATA} ${nonce}\n` });

/**
 * Names the patch file of one index position.
 *
 * @param {number} index - The 1-based position in the patch index.
 * @returns {string} The file path relative to the context folder.
 */
export const patchFileName = (index) => `patches/${String(index).padStart(4, '0')}.patch`;

// WHY: git writes no byte and counts no line for a listed change only when its path matched nothing, as for a name that did not decode as UTF-8.
const unmatched = (patch) => patch.bytes === 0 && patch.added === null && patch.removed === null;

/**
 * Builds the patch index of the context folder and turns the patches beyond the context budget into stubs.
 *
 * A patch that its stream cut at the per-patch cap, or that would push the kept bytes beyond the
 * per-review budget, becomes a stub with its path, its size and its line counts. A patch of a listed
 * change that git matched with no byte and no line count becomes a stub as well, because that change
 * never reached the patch file. Every other patch keeps its file and its 1-based position.
 *
 * Complexity: one pass, O(n) in the count of patches.
 *
 * @param {{path: string, bytes: number, added: number | null, removed: number | null, truncated: boolean, source?: string}[]} patches - The streamed patches in path order.
 * @param {{perPatchBytes: number, perReviewBytes: number}} budget - The context budget per patch and per review.
 * @returns {{entries: {index: number, path: string, file: string, bytes: number, source?: string}[], stubs: DataBlock['stubs'], totalBytes: number}} The index entries, the stubs and the bytes that the index keeps.
 */
export const patchIndex = (patches, budget) => {
  // PERF: the index grows by push in one pass; a copy per patch made the planning quadratic in the count of changed paths.
  const entries = [];
  const stubs = [];
  let totalBytes = 0;
  patches.forEach((patch, at) => {
    if (unmatched(patch) || patch.truncated || patch.bytes > budget.perPatchBytes || totalBytes + patch.bytes > budget.perReviewBytes) {
      stubs.push({ path: patch.path, bytes: patch.bytes, added: patch.added, removed: patch.removed });
      return;
    }
    entries.push({ index: at + 1, path: patch.path, file: patchFileName(at + 1), bytes: patch.bytes, ...(patch.source ? { source: patch.source } : {}) });
    totalBytes += patch.bytes;
  });
  return { entries, stubs, totalBytes };
};

const GUIDANCE = Object.freeze({
  inline:
    'Use the repository context below as primary evidence. The workspace holds the full code, so read further files with your file tools when a finding needs more context.',
  context:
    'The repository context below is a summary with a patch index. The patch files sit in the context folder that this run adds to the workspace. Read the patches with your file tools before you finalize findings. Cite repository paths in findings, never the paths of context files.',
});

/**
 * Returns the collection guidance of one input mode.
 *
 * The inline guidance names the repository context of the prompt as primary evidence. The
 * context-file guidance names the patch index and the context folder and asks for repository paths in findings.
 *
 * @param {'inline' | 'context'} mode - The input mode of the review.
 * @returns {string} The guidance text.
 */
export const guidance = (mode) => GUIDANCE[mode] ?? GUIDANCE.inline;
