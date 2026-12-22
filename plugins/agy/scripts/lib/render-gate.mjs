// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Renders the stored result of a stop-time review gate job for the result command, without effects. */

import { candidateLines } from './render-inherited.mjs';
import { renderNotice } from './render-notice.mjs';
import { resultAdditions } from './render-result.mjs';
import { OVERLAY_NOTICE, ROOT_NOTICE } from './render-status.mjs';
import { resumableRoot, resumeLineTexts } from './render-task.mjs';
import { LIMITS, clean, delegateBlock, oneLine } from './render-text.mjs';

/**
 * The values that the gate result view needs, from `result.json` and `request.json` of the gate job.
 *
 * The view never holds patch content or Claude's message. It prints the resume lines whenever a
 * conversation id exists, also after the opt-in cleanup removed the conversation.
 *
 * @typedef {object} GateRenderInput
 * @property {string} jobId - The gate job id.
 * @property {import('./outcome.mjs').Outcome} outcome - The classified outcome.
 * @property {'allow' | 'block' | 'none' | null} decision - The Stop decision that the gate policy took; none for `gate_abandoned`; null until the Stop entry records it in `gate-decision.json`.
 * @property {import('./gate-policy.mjs').GateVerdict | null} verdict - The verdict, or null.
 * @property {string[]} groundedPaths - The grounded window paths.
 * @property {{pathCount: number, baseCommit: string}} window - The window summary.
 * @property {string | null} conversationId - The agy conversation id, or null.
 * @property {string} workspaceRoot - The workspace root for the resume lines.
 * @property {string | null} systemMessage - The systemMessage of the Stop that decided, or null.
 */

/**
 * The record of the Stop decision of a gate job, `workspaces/<key>/jobs/<job id>/gate-decision.json`, which the Stop entry creates once.
 *
 * A result reader adds it to the result record under `gateDecision`.
 *
 * @typedef {object} GateDecisionRecord
 * @property {number} schemaVersion - The schema version of the record.
 * @property {'allow' | 'block' | 'none'} decision - The Stop decision.
 * @property {string} source - What decided.
 * @property {string | null} failureClass - The failure class that decided, or null.
 * @property {string | null} systemMessage - The systemMessage of that Stop, or null.
 * @property {string | null} windowHash - The window hash.
 * @property {string} at - The decision time.
 */

export { OVERLAY_NOTICE };

/**
 * Builds the two resume lines of a conversation in its workspace root, or a notice when no safe line exists.
 *
 * @param {string | null} conversationId - The conversation id.
 * @param {string | null} root - The workspace root.
 * @returns {{lines: string[], notices: string[]}} The resume lines in the POSIX and the PowerShell form, and the notices.
 */
export const resumeLines = (conversationId, root) => {
  if (!conversationId || !root) return { lines: [], notices: [] };
  return resumableRoot(root) ? { lines: resumeLineTexts(root, conversationId), notices: [] } : { lines: [], notices: [ROOT_NOTICE] };
};

const decisionOf = (record, input) => {
  const stored = record.gateDecision?.decision;
  if (stored === 'allow' || stored === 'block' || stored === 'none') return stored;
  if (input.decision === 'allow' || input.decision === 'block' || input.decision === 'none') return input.decision;
  return record.outcome?.failureClass === 'gate_abandoned' ? 'none' : 'unknown';
};

const verdictLines = (input) => {
  const verdict = input.verdict;
  const window = input.window ?? { pathCount: 0, baseCommit: '' };
  return [
    ...(verdict ? [`Verdict: ${oneLine(verdict.decision, LIMITS.line)}`, `Reason: ${clean(verdict.reason, 1000).trim()}`] : ['Verdict: none']),
    ...(input.groundedPaths?.length > 0 ? [`Paths: ${oneLine(input.groundedPaths.join(', '), LIMITS.text)}`] : []),
    `Window: ${window.pathCount} paths, base commit ${oneLine(window.baseCommit, LIMITS.line)}`,
  ];
};

const EMPTY_ADDITIONS = Object.freeze({ head: [], block: [], notices: [] });

/**
 * Renders the result view of a gate job: its decision, its window and the review inside the delegate block.
 *
 * The block also lists the inherited-configuration candidates that the notices of the record name,
 * and the notices outside it give their fixed texts.
 *
 * The shared result additions supply the owner, lineage, billing and diagnostics lines and the run
 * details. The view adds the resume lines and the overlay notice itself when the additions lack them.
 *
 * @param {object} record - The content of `result.json` of the gate job, with `gateDecision` when the Stop entry recorded one.
 * @param {import('./job-control.mjs').JobView} view - The job view.
 * @param {string} nonce - The rendering nonce that the shell drew.
 * @param {{head: string[], block: string[], notices: string[]}} [additions] - The shared result additions; the result renderer computes them by default.
 * @returns {string} The rendered result, ending with a line break.
 */
export const renderGateResult = (record, view, nonce, additions = resultAdditions(record, view)) => {
  const input = record.renderInput ?? {};
  const shared = additions ?? EMPTY_ADDITIONS;
  const outcome = record.outcome ?? input.outcome ?? { state: view?.state ?? 'unknown', failureClass: view?.failureClass ?? null };
  const jobId = input.jobId ?? record.jobId ?? view?.id ?? 'unknown';
  const conversationId = input.conversationId ?? record.facts?.conversationId ?? null;
  const resume = shared.block.some((line) => line.startsWith('Resume (')) ? { lines: [], notices: [] } : resumeLines(conversationId, input.workspaceRoot ?? null);
  const systemMessage = record.gateDecision?.systemMessage ?? input.systemMessage ?? null;
  const notices = [...new Set([
    ...(systemMessage ? systemMessage.split('\n') : []),
    ...(record.notices ?? []).map((notice) => renderNotice(notice, 'gate')).filter(Boolean),
    ...shared.notices,
    ...resume.notices,
    ...(shared.notices.includes(OVERLAY_NOTICE) ? [] : [OVERLAY_NOTICE]),
  ])];
  const lines = [
    '# Review Gate',
    `Outcome: ${outcome.state}   Class: ${outcome.failureClass ?? 'none'}   Job: ${jobId}   Decision: ${decisionOf(record, input)}`,
    ...shared.head,
    ...delegateBlock(
      [
        ...(conversationId ? [`Conversation: ${oneLine(conversationId, LIMITS.line)}`] : []),
        ...verdictLines(input),
        ...candidateLines(record.notices),
        ...shared.block,
        ...resume.lines,
      ],
      nonce,
    ),
    'Notices:',
    ...notices.map((notice) => `- ${notice}`),
  ];
  return `${lines.join('\n')}\n`;
};
