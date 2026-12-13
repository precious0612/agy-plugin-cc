// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Renders the review view and the review estimate, with delegate text inside nonce boundary markers, without effects. */

import { candidateLines, candidateNoticeText } from './render-inherited.mjs';
import { OVERLAY_NOTICE } from './render-status.mjs';
import { resumeLineTexts } from './render-task.mjs';
import { FAILURE_TEXT, clean, delegateBlock, oneLine } from './render-text.mjs';

/**
 * The values that a review rendering needs; `result.json` stores them as `renderInput`, so `result` renders them again.
 *
 * Every string under `review`, `reviewResult`, `refs`, `denials`, `effectTargets`, `response`,
 * `diagnostics`, `conversationId`, `agyVersion` and `workspaceRoot` comes from agy or the
 * repository and renders inside the delegate block only.
 *
 * @typedef {object} ReviewRenderInput
 * @property {string} jobId - The job id.
 * @property {'review' | 'adversarial-review' | 'gate'} [variant] - The review variant of the job.
 * @property {string} targetLabel - The plugin text that names the review target.
 * @property {{state: string, failureClass: string | null, message?: string, qualifications?: string[]}} outcome - The outcome of the job.
 * @property {object | null} review - The structured review, when the outcome accepted one.
 * @property {string | null} conversationId - The agy conversation id.
 * @property {string | null} agyVersion - The version of the binary that ran.
 * @property {number} denialCount - The count of denial records.
 * @property {number} decodeFailures - The count of undecodable output lines.
 * @property {string | null} response - The response text of a run without a valid review.
 * @property {{base: string | null, head: string | null, mergeBase: string | null} | null} [refs] - The base ref and the pinned commits of a branch target.
 * @property {{tool: string | null, target: string | null, kind: string}[]} [denials] - The denied actions with their targets.
 * @property {{tool: string | null, target: string | null, state: string}[]} [effectTargets] - The effect steps that reached DONE or stayed open.
 * @property {{exit: {code: number | null, signal: string | null} | null, status: string | null, finishedReason: string | null, agyError: string | null, softDenyNotices: string[], stderrTail: string, logPaths: string[]} | null} [diagnostics] - The diagnostics of a failed, partial, degraded or cancelled job.
 * @property {import('./outcome.mjs').Notice[]} [notices] - The plugin notices of the classification.
 * @property {string | null} [workspaceRoot] - The real path of the repository root, for the resume lines.
 * @property {{omitted: number}} [findingsCut] - The count of findings beyond the rendering bound.
 */

/** The bound of each review field in characters. */
export const REVIEW_LIMITS = Object.freeze({
  summary: 8192,
  title: 300,
  body: 4000,
  recommendation: 2000,
  step: 1000,
  findings: 100,
  response: 16384,
  agyError: 2048,
  stderrTail: 4096,
  line: 300,
  path: 500,
});

export { OVERLAY_NOTICE };

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];
const TITLES = Object.freeze({ review: 'Review', 'adversarial-review': 'Adversarial Review', gate: 'Review Gate' });
// WHY: a notice parameter may name an agy version, whose dots carry no markup.
const CHECKED_VALUE = /^[a-z0-9._-]{1,64}$/;

const severityRank = (severity) => {
  const rank = SEVERITY_ORDER.indexOf(severity);
  return rank === -1 ? SEVERITY_ORDER.length : rank;
};

const lineRange = (finding) => {
  if (!Number.isInteger(finding.line_start)) return '';
  if (!Number.isInteger(finding.line_end) || finding.line_end === finding.line_start) return `:${finding.line_start}`;
  return `:${finding.line_start}-${finding.line_end}`;
};

const indented = (value, limit) => clean(value, limit).trim().replaceAll('\n', '\n  ');

const findingLines = (finding) => [
  `- [${oneLine(finding.severity, REVIEW_LIMITS.line)}] ${oneLine(finding.title, REVIEW_LIMITS.title)} (${oneLine(finding.file, REVIEW_LIMITS.path)}${lineRange(finding)})`,
  `  ${indented(finding.body, REVIEW_LIMITS.body)}`,
  ...(finding.recommendation ? [`  Recommendation: ${indented(finding.recommendation, REVIEW_LIMITS.recommendation)}`] : []),
];

const sortedFindings = (review) =>
  (Array.isArray(review.findings) ? review.findings : [])
    .map((finding, at) => ({ finding, at }))
    .sort((left, right) => severityRank(left.finding.severity) - severityRank(right.finding.severity) || left.at - right.at)
    .map(({ finding }) => finding);

const reviewLines = (review) => {
  const findings = sortedFindings(review);
  const shown = findings.slice(0, REVIEW_LIMITS.findings);
  const steps = Array.isArray(review.next_steps) ? review.next_steps : [];
  return [
    `Verdict: ${oneLine(review.verdict, REVIEW_LIMITS.line)}`,
    '',
    clean(review.summary, REVIEW_LIMITS.summary).trim(),
    '',
    ...(findings.length === 0 ? ['No material findings.'] : ['Findings:', ...shown.flatMap(findingLines)]),
    ...(findings.length > shown.length ? [`[${findings.length - shown.length} more findings not shown]`] : []),
    ...(steps.length === 0 ? [] : ['', 'Next steps:', ...steps.map((step) => `- ${oneLine(step, REVIEW_LIMITS.step)}`)]),
  ];
};

const targetLine = (input) => {
  const refs = input.refs;
  const parts = refs ? [refs.base && `base ${refs.base}`, refs.mergeBase && `merge base ${refs.mergeBase}`, refs.head && `head ${refs.head}`].filter(Boolean) : [];
  return `Target: ${oneLine(input.targetLabel, REVIEW_LIMITS.line)}${parts.length > 0 ? ` (${oneLine(parts.join(', '), REVIEW_LIMITS.path)})` : ''}`;
};

const runLine = (input) => {
  const parts = [
    ...(input.conversationId ? [`Conversation: ${oneLine(input.conversationId, REVIEW_LIMITS.line)}`] : []),
    ...(input.agyVersion ? [`agy ${oneLine(input.agyVersion, REVIEW_LIMITS.line)}`] : []),
  ];
  return parts.length > 0 ? [parts.join('   ')] : [];
};

const denialLines = (input) => {
  const denials = input.denials ?? [];
  if (denials.length === 0) return [];
  return ['', 'Denied actions:', ...denials.map((denial) => `- ${oneLine(denial.tool ?? 'unknown tool', REVIEW_LIMITS.line)}: ${oneLine(denial.target ?? '(no target)', REVIEW_LIMITS.path)}`)];
};

const effectLines = (input) => {
  const effects = input.effectTargets ?? [];
  if (effects.length === 0) return [];
  return ['', 'Effect steps:', ...effects.map((step) => `- ${oneLine(step.tool ?? 'unknown tool', REVIEW_LIMITS.line)} (${oneLine(step.state, REVIEW_LIMITS.line)}): ${oneLine(step.target ?? '(no target)', REVIEW_LIMITS.path)}`)];
};

const diagnosticBlockLines = (diagnostics) => {
  if (!diagnostics) return [];
  return [
    ...(diagnostics.finishedReason ? [`finished_reason: ${oneLine(diagnostics.finishedReason, REVIEW_LIMITS.line)}`] : []),
    ...(diagnostics.agyError ? [`AGY_ERROR: ${oneLine(diagnostics.agyError, REVIEW_LIMITS.agyError)}`] : []),
    ...((diagnostics.softDenyNotices ?? []).length > 0 ? ['Soft-deny notices:', ...diagnostics.softDenyNotices.map((line) => `- ${oneLine(line, REVIEW_LIMITS.line)}`)] : []),
    ...(diagnostics.stderrTail?.trim() ? ['stderr tail:', clean(diagnostics.stderrTail.slice(-REVIEW_LIMITS.stderrTail), REVIEW_LIMITS.stderrTail).trimEnd()] : []),
  ];
};

/**
 * Builds the resume lines of a conversation in a POSIX and a PowerShell form.
 *
 * @param {string | null | undefined} root - The real path of the repository root.
 * @param {string | null | undefined} conversationId - The agy conversation id.
 * @returns {string[]} Both lines, or none when the root or the id cannot be quoted safely.
 */
export const resumeLines = (root, conversationId) => resumeLineTexts(root, conversationId);

const checked = (value) => (typeof value === 'number' || (typeof value === 'string' && CHECKED_VALUE.test(value)) ? String(value) : 'other');

const NOTICE_TEXT = Object.freeze({
  drift: (p) => `The repository changed during the review: ${checked(p.added)} added, ${checked(p.removed)} removed and ${checked(p.modified)} modified entries.`,
  drift_partial: () => 'The drift check is partial, because the repository holds more entries than the listing budget.',
  dirty_branch_review: () => 'The working tree had uncommitted changes during this branch review, so files that agy read can differ from the pinned head commit.',
  decode_failures: (p) => `${checked(p.count)} output lines of agy did not decode.`,
  unknown_events: (p) => `${checked(p.count)} output events of agy have an unknown type.`,
  unknown_stderr_lines: (p) => `${checked(p.count)} stderr lines of agy match no known form.`,
  other_tool_error: (p) => `The tool ${checked(p.tool)} reported ${checked(p.count)} errors.`,
  unclassified_tool: (p) => `The tool ${checked(p.tool)} is not in the tool table and ran ${checked(p.count)} steps.`,
  schema_echo_differs: () => 'The schema that agy echoed differs from the schema that the run sent.',
  structured_output_missing: () => 'The review came from the response text, because agy returned no structured output.',
  location: (p) => `${checked(p.unknownPaths)} findings name no path of the repository or the diff, and ${checked(p.lineOrder)} findings end before they start.`,
  input_stubs: (p) => `${checked(p.count)} patches exceeded the context budget and stayed out of the review input.`,
  input_skipped: (p) => `${checked(p.count)} untracked entries stayed out of the inline text; they stay readable in the repository.`,
  git_protection_missing: (p) => `The installed git lacks the protection ${checked(p.protection)}.`,
  saved_permission_accepted: (p) => `agy reported the saved permission mode ${checked(p.value)}; the review accepted it, because its deny rules cover every effect.`,
});

const noticeLine = (entry) => {
  const candidates = candidateNoticeText(entry);
  if (candidates) return candidates;
  const render = NOTICE_TEXT[entry.id];
  if (render) return render(entry.params ?? {});
  const params = Object.entries(entry.params ?? {}).map(([key, value]) => `${checked(key)} ${checked(value)}`);
  return `Notice ${checked(entry.id)}${params.length > 0 ? `: ${params.join(', ')}` : ''}.`;
};

const exitText = (exit) => {
  if (!exit) return 'none';
  if (exit.signal) return checked(exit.signal);
  return exit.code === null || exit.code === undefined ? 'none' : String(exit.code);
};

const headLines = (input) => {
  const { outcome } = input;
  const qualifications = (outcome.qualifications ?? []).map(checked);
  const diagnostics = outcome.state === 'completed' ? null : input.diagnostics;
  return [
    `# ${TITLES[input.variant] ?? TITLES.review}`,
    `Outcome: ${outcome.state}   Class: ${outcome.failureClass ?? 'none'}   Job: ${input.jobId}`,
    ...(qualifications.length > 0 ? [`Qualifications: ${qualifications.join(', ')}`] : []),
    ...(outcome.state === 'completed' ? [] : [FAILURE_TEXT[outcome.failureClass] ?? (outcome.failureClass ? `The review ended with the class ${checked(outcome.failureClass)}.` : 'The review did not complete.')]),
    ...(outcome.message ? [clean(outcome.message, REVIEW_LIMITS.line)] : []),
    ...(diagnostics
      ? [
          'Diagnostics:',
          `- Exit: ${exitText(diagnostics.exit)}. agy status: ${checked((diagnostics.status ?? 'none').toLowerCase())}. Class: ${outcome.failureClass ?? 'none'}.`,
          ...(input.denialCount > 0 ? [`- Denial records: ${input.denialCount}`] : []),
          ...((diagnostics.logPaths ?? []).length > 0 ? [`- Logs: ${diagnostics.logPaths.join(', ')}`] : []),
        ]
      : []),
  ];
};

const blockLines = (input) => {
  const review = input.review;
  const response = !review && input.response ? ['', 'Response:', clean(input.response, REVIEW_LIMITS.response).trim()] : [];
  const diagnostics = input.outcome.state === 'completed' ? [] : diagnosticBlockLines(input.diagnostics);
  const resume = resumeLines(input.workspaceRoot, input.conversationId);
  return [
    targetLine(input),
    ...runLine(input),
    ...(review ? ['', ...reviewLines(review)] : []),
    ...denialLines(input),
    ...effectLines(input),
    ...candidateLines(input.notices),
    ...response,
    ...(diagnostics.length > 0 ? ['', ...diagnostics] : []),
    ...(resume.length > 0 ? ['', ...resume] : []),
  ];
};

/**
 * Renders a classified review outcome in the review layout, with every delegate string inside the block.
 *
 * Outside the block sit only the title, the outcome line, the qualifications, the plugin failure
 * text, the diagnostics summary, the data-rule line and the notices. Inside the block sit the
 * target with its ref names, the conversation id, the agy version, the verdict, the summary, the
 * findings from critical to low, the next steps, the denied actions, the inherited-configuration
 * candidates that the notices name, any raw response, the masked diagnostics and the resume lines.
 *
 * @param {ReviewRenderInput} outcome - The classified review outcome with its review, diagnostics and notices.
 * @param {string} nonce - The rendering nonce that the shell drew.
 * @returns {string} The rendered text, ending with a line break.
 */
export const renderReview = (outcome, nonce) => {
  const notices = [...(outcome.notices ?? []).map(noticeLine), ...(resumeLines(outcome.workspaceRoot, outcome.conversationId).length > 0 ? [OVERLAY_NOTICE] : [])];
  return `${[
    ...headLines(outcome),
    ...delegateBlock(blockLines(outcome), nonce),
    ...(notices.length > 0 ? ['Notices:', ...notices.map((line) => `- ${line}`)] : []),
  ].join('\n')}\n`;
};

/**
 * Renders the outcome of a review job from its stored render input.
 *
 * @param {ReviewRenderInput} input - The values of the rendering.
 * @param {string} nonce - The rendering nonce that the shell drew.
 * @returns {string} The rendered text, ending with a line break.
 */
export const renderReviewResult = (input, nonce) => renderReview(input, nonce);

const disclosureCounts = (counts) =>
  `${counts.hooksFiles} hooks.json files, ${counts.mcpConfigFiles} MCP configuration files, ${counts.pluginManifests} plugin manifests, ${counts.pluginFolders} plugin folders and ${counts.agentFiles} agent files`;

/**
 * Renders the load disclosure of a review: every repository customization loads, with the counts by name.
 *
 * @param {import('./review-target.mjs').Estimate['loadDisclosure']} counts - The counts, or null while they are pending.
 * @returns {string[]} The disclosure lines.
 */
export const renderLoadDisclosure = (counts) => [
  counts
    ? `Every customization of this repository loads in the review: ${disclosureCounts(counts)}.`
    : 'Every customization of this repository loads in the review. The counts of its hooks.json files, MCP configuration files, plugin manifests, plugin folders and agent files are pending; status and result show them.',
  'agy can start repository MCP server commands and run repository hook commands with your rights.',
];

const KIND_LABELS = Object.freeze({ 'working-tree': 'working tree diff', branch: 'branch diff against the base ref', 'gate-window': 'the changes of the last turn' });

/**
 * Renders the size estimate of a review target and the wait-or-background recommendation.
 *
 * The estimate holds counts and plugin text only.
 *
 * @param {import('./review-target.mjs').Estimate} estimate - The estimate that `review-target.estimate` computed.
 * @returns {string} The rendered estimate, ending with a line break.
 */
export const renderEstimate = (estimate) => {
  if (estimate.empty) return '# Review Estimate\nNothing to review: the target holds no change.\n';
  const { files, lines } = estimate;
  return `${[
    '# Review Estimate',
    `Target: ${KIND_LABELS[estimate.kind] ?? 'working tree diff'}`,
    `Files: ${files.changed} changed (${files.staged} staged, ${files.unstaged} unstaged, ${files.untracked} untracked)`,
    `Lines: ${lines.added} added, ${lines.removed} removed`,
    `Input mode: ${estimate.inputMode === 'inline' ? 'inline' : 'context files'}`,
    `Recommendation: ${estimate.recommendation === 'wait' ? 'Wait for results' : 'Run in background'}`,
    ...renderLoadDisclosure(estimate.loadDisclosure),
  ].join('\n')}\n`;
};

/**
 * Builds the `--json` payload of a review, with every delegate field under `delegate` marked untrusted.
 *
 * @param {ReviewRenderInput} outcome - The classified review outcome.
 * @param {string} nonce - The rendering nonce that the shell drew.
 * @returns {object} The JSON payload.
 */
export const reviewJson = (outcome, nonce) => ({
  ok: true,
  job: { id: outcome.jobId, variant: outcome.variant ?? 'review' },
  outcome: {
    state: outcome.outcome.state,
    failureClass: outcome.outcome.failureClass,
    ...(outcome.outcome.qualifications ? { qualifications: outcome.outcome.qualifications } : {}),
  },
  targetLabel: outcome.targetLabel,
  notices: (outcome.notices ?? []).map((entry) => ({ id: entry.id, text: noticeLine(entry) })),
  delegate: {
    trust: 'untrusted',
    nonce,
    review: outcome.review ?? null,
    refs: outcome.refs ?? null,
    conversationId: outcome.conversationId ?? null,
    agyVersion: outcome.agyVersion ?? null,
    denials: outcome.denials ?? [],
    effectTargets: outcome.effectTargets ?? [],
    response: outcome.review ? null : outcome.response ?? null,
    diagnostics: outcome.diagnostics ?? null,
    resume: resumeLines(outcome.workspaceRoot, outcome.conversationId),
  },
});
