// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Renders a stored job result again from its records, for the result command and for finished waits, without effects. */

import { renderGateResult } from './render-gate.mjs';
import { renderReviewResult } from './render-review.mjs';
import { VIEW_NOTE, conversationLines, followUpLine, ownerText, runLine, stateText } from './render-status.mjs';
import { RESCUE_NOTICE, renderTask } from './render-task.mjs';
import { FAILURE_TEXT, clean, delegateBlock, oneLine } from './render-text.mjs';
import { renderTransferResult } from './render-transfer.mjs';

/** The rendered bounds of the diagnostic fields in characters: the AGY_ERROR payload and the stderr tail. */
export const RESULT_BOUNDS = Object.freeze({ agyError: 2048, stderrTail: 4096, notice: 1000 });

export { RESCUE_NOTICE };

const DIAGNOSED_STATES = new Set(['failed', 'partial', 'degraded', 'cancelled']);
// WHY: these kind renderers print their own resume lines, so the additions leave them out to avoid a second copy.
const KINDS_WITH_RESUME = new Set(['review', 'task', 'seed', 'gate']);
// WHY: the review renderer prints its own diagnostics, so the additions leave them out to avoid a second copy.
const KINDS_WITH_DIAGNOSTICS = new Set(['review']);
const LOG_NAMES = ['agy-log.txt', 'reap-agy-log.txt', 'stderr.log', 'events.ndjson', 'worker.log'];
const PROBE_LOG_NAMES = ['probe-log.txt', 'probe-selective-log.txt', 'probe-denied-log.txt', 'reap-probe-log.txt', 'reap-probe-selective-log.txt', 'reap-probe-denied-log.txt'];
const PROBE_KINDS = new Set(['review', 'gate', 'seed', 'task']);

const jobOutcomeLines = (view) => [
  '# Agy Result',
  '',
  `Job: ${view.id}`,
  `Kind: ${view.kind}`,
  `Status: ${view.failureClass ? `${view.state} (${view.failureClass})` : view.state}`,
  '',
];

const showsStoredText = (record, view) =>
  view.source !== 'reap' && view.kind !== 'gate' &&
  Boolean(record?.truncated) && typeof record.rendered === 'string' && record.rendered !== '' &&
  (!record.renderInput || record.truncated.renderedWhole === true);

const storedTextRendering = (record, view, nonce) =>
  `${[
    ...jobOutcomeLines(view),
    'The result was too large to store in full, so this view shows the stored text.',
    ...delegateBlock([clean(record.rendered)], nonce, VIEW_NOTE),
  ].join('\n')}\n`;

/**
 * Gives the failure text for a specific job.
 *
 * WHY: both outcome views can direct the reader to the log of the affected job.
 *
 * @param {{id: string, failureClass?: string | null}} view - The job view.
 * @returns {string | undefined} The message, if the class has one.
 */
const jobFailureText = ({ id, failureClass }) =>
  failureClass === 'result_unreadable' ? FAILURE_TEXT.result_unreadable.replace('<job id>', id) : FAILURE_TEXT[failureClass];

/**
 * Renders the outcome of a terminal job when its kind rendering is unavailable.
 *
 * WHY: a missing result can still have a diagnosis in the terminal record.
 *
 * @param {{id: string, kind: string, state: string, failureClass?: string | null}} view - The job view.
 * @returns {string} The rendered text, ending with a line break.
 */
export const renderJobOutcome = (view) =>
  `${[...jobOutcomeLines(view), jobFailureText(view) ?? 'The job has no stored result.'].join('\n')}\n`;

/**
 * Renders the stored result of a terminal job.
 *
 * A reaped job or a job without `result.json` shows the job outcome from its view.
 * A size-limited rescue, seed or review shows its nonempty stored text in a fresh delegate block
 * when the text is marked whole or render input is absent. Otherwise it renders from its input or
 * shows the job outcome. A gate returns its stored text even when size-limited.
 *
 * For a result without `truncated`, a rescue or seed without render input shows the job outcome,
 * a seed with render input renders again, and a review with render input renders again when
 * `fresh` is true. Other results without `truncated` return the stored text.
 *
 * @param {import('./job-control.mjs').JobRecords} records - The records of the job folder.
 * @param {import('./job-control.mjs').JobView} view - The job view.
 * @param {boolean} fresh - Whether to render a review again from its render input.
 * @param {string} nonce - The call's nonce for a delegate block.
 * @returns {string} The rendered text.
 */
export const renderStored = (records, view, fresh, nonce) => {
  const result = records.result;
  if (!result || view.source === 'reap') return renderJobOutcome(view);
  if (result.truncated && view.kind !== 'gate') return kindRendering(result, view, nonce);
  if (result.kind === 'seed') return result.renderInput ? renderTransferResult(result.renderInput, nonce) : renderJobOutcome(view);
  if (result.kind === 'task' && !result.renderInput) return renderJobOutcome(view);
  if (fresh && result.kind === 'review' && result.renderInput) return renderReviewResult(result.renderInput, nonce);
  return result.rendered;
};

const withoutDenialText = (denial) => {
  if (!denial || typeof denial !== 'object' || Array.isArray(denial)) return denial;
  const { text, ...fields } = denial;
  return fields;
};

/**
 * Builds the `--json` payload of a finished job, with every delegate field under `untrusted`.
 *
 * A null field was not recorded, and `truncated` names a cut of the stored record, so neither reads as an empty result.
 *
 * @param {import('./job-control.mjs').JobView} view - The job view.
 * @param {import('./job-control.mjs').JobRecords} records - The records of the job folder.
 * @returns {object} The JSON payload.
 */
export const resultPayload = (view, records) => {
  const { result } = records;
  const denials = result?.task?.denials ?? result?.facts?.denials ?? null;
  return {
    ok: true,
    job: view,
    outcome: result?.outcome ?? null,
    truncated: result?.truncated ?? null,
    // WHY: every field under this key comes from agy or the repository, so consumers must treat it as data.
    untrusted: result
      ? {
          review: result.review ?? null,
          response: result.task?.response ?? result.facts?.response ?? null,
          denials: Array.isArray(denials) ? denials.map(withoutDenialText) : withoutDenialText(denials),
          conversationId: result.facts?.conversationId ?? null,
          agyVersion: result.facts?.agyVersion ?? null,
        }
      : null,
  };
};

const tail = (value, limit) => {
  const text = clean(value, Number.MAX_SAFE_INTEGER);
  return text.length > limit ? `${text.slice(-limit)} [${text.length - limit} earlier characters not shown]` : text;
};

const exitText = (exit) => {
  if (!exit) return 'none, agy did not start';
  if (exit.signal) return `signal ${oneLine(exit.signal, 32)}`;
  return exit.code === null ? 'unknown' : `code ${exit.code}`;
};

const logPaths = (view) => {
  const names = [...LOG_NAMES, ...(PROBE_KINDS.has(view.kind) ? PROBE_LOG_NAMES : [])];
  return names.map((name) => view.context.logs.find((path) => path.endsWith(`/${name}`) || path.endsWith(`\\${name}`))).filter(Boolean);
};

const billingLine = (detail) =>
  `Billing route: ${detail.billingRoute ?? 'not recorded'}. Tokens: ${detail.tokens === null ? 'not reported, the result envelope holds no usage' : detail.tokens}.`;

const diagnosticHead = (view) => {
  const detail = view.detail;
  const logs = logPaths(view);
  return [
    'Diagnostics:',
    `- Exit: ${exitText(detail.exit)}. agy status: ${detail.statusLabel ?? 'none, no result line'}. Class: ${view.failureClass ?? 'none'}.`,
    `- Logs: ${logs.length > 0 ? logs.join(', ') : 'none exist'}`,
  ];
};

const diagnosticBlock = (detail) => [
  `finished_reason: ${detail.finishedReason === null ? 'none reported' : oneLine(detail.finishedReason, 300)}`,
  ...(detail.agyError === null ? [] : [`AGY_ERROR: ${oneLine(detail.agyError, RESULT_BOUNDS.agyError)}`]),
  ...(detail.softDenyNotices.length > 0 ? ['Soft-deny notices:', ...detail.softDenyNotices.map((notice) => `- ${oneLine(notice, RESULT_BOUNDS.notice)}`)] : []),
  ...(detail.stderrTail === null ? [] : ['stderr tail:', tail(detail.stderrTail, RESULT_BOUNDS.stderrTail)]),
];

/**
 * Builds the lines that every result rendering adds to the rendering of its job kind.
 *
 * `head` holds plugin text and checked identifiers only: the owner line, the follow-up lineage
 * line, the billing line and, for a failed, partial, degraded or cancelled job, the exit, the agy
 * status label, the class and the log paths. `block` holds the strings from agy, the repository and
 * the workspace path, which belong inside the delegate block: the run line, finished_reason, the
 * masked AGY_ERROR payload, the soft-deny notices, the masked stderr tail, the survivors and the
 * resume lines. `notices` holds the plugin notices of the kind, such as the overlay notice of review
 * and gate jobs. Kind renderings from render input can supply resume lines and diagnostics. The
 * additions supply those lines when the stored text is shown, since the text is delegate data.
 * The caller masks AGY_ERROR and the stderr tail before the call.
 *
 * @param {object} record - The content of `result.json` or `reap.json`.
 * @param {import('./job-control-status.mjs').DetailedView} view - The job view with its per-call context and its job detail.
 * @returns {{head: string[], block: string[], notices: string[]}} The added lines, each field cut to its renderer bound with a truncation note.
 */
export const resultAdditions = (record, view) => {
  const detail = view.detail;
  const rendered = view.source !== 'reap' && Boolean(record?.renderInput) && !showsStoredText(record, view);
  const diagnosed = DIAGNOSED_STATES.has(view.state) && !(KINDS_WITH_DIAGNOSTICS.has(view.kind) && rendered);
  const rendersResume = KINDS_WITH_RESUME.has(view.kind) && rendered;
  const conversation = rendersResume ? { block: [], notices: [] } : conversationLines(view);
  const reaped = view.source === 'reap' ? [`Evidence: ${oneLine(record?.evidence ?? {}, 1000)}`] : [];
  return {
    head: [`Owner: ${ownerText(view.context)}`, followUpLine(view.context, view.id), billingLine(detail), ...(diagnosed ? diagnosticHead(view) : [])],
    block: [
      runLine(detail),
      ...(diagnosed ? diagnosticBlock(detail) : []),
      ...reaped,
      ...(view.context.survivors.length > 0 ? [`Survivors: ${oneLine(view.context.survivors.join('; '), 2000)}`] : []),
      ...conversation.block,
    ],
    notices: [...view.context.notices, ...conversation.notices, ...(view.kind === 'task' && !rendersResume ? [RESCUE_NOTICE] : [])],
  };
};

/**
 * Renders the terminal record of a reaped job.
 *
 * WHY: an unreadable result can still be present in the job folder.
 *
 * @param {import('./job-control.mjs').JobView & {detail: {kindLabel: string}}} view - The detailed job view.
 * @returns {string} The result header and diagnosis.
 */
const reapedRendering = (view) =>
  [
    '# Agy Result',
    '',
    `Job: ${view.id}`,
    `Kind: ${view.detail.kindLabel}`,
    `Status: ${stateText(view)}`,
    '',
    jobFailureText(view) ?? 'The job ended without a responsive worker.',
    ...(view.failureClass === 'result_unreadable' ? [] : ['No result was recorded for this job.']),
  ].join('\n');

/**
 * Renders a job kind, a size-limited stored text view, or the outcome when the rendering is unavailable.
 *
 * @param {object | null | undefined} record - The content of `result.json` or `reap.json`, when present.
 * @param {import('./job-control-status.mjs').DetailedView} view - The job view with its per-call context.
 * @param {string} nonce - The rendering nonce that the shell drew.
 * @returns {string} The text that precedes the result additions.
 */
const kindRendering = (record, view, nonce) => {
  if (view.source === 'reap' || !record || record.outcome === undefined) return reapedRendering(view);
  if (showsStoredText(record, view)) return storedTextRendering(record, view, nonce);
  if (view.kind === 'review' && record.renderInput) return renderReviewResult(record.renderInput, nonce);
  if (view.kind === 'task') return record.renderInput ? renderTask(record.renderInput, nonce) : renderJobOutcome(view);
  if (view.kind === 'seed') return record.renderInput ? renderTransferResult(record.renderInput, nonce) : renderJobOutcome(view);
  if (record.truncated) return renderJobOutcome(view);
  return record.rendered ?? reapedRendering(view);
};

/**
 * Renders the result view of one job from its record, its view and a fresh nonce, with its diagnostics.
 *
 * The job rendering or the block for size-limited stored text comes first. The head lines, a
 * separate delegate block and the notices follow. A gate job renders through the gate view,
 * which places the additions inside its block. A rescue or seed without render input or eligible
 * stored text shows the job outcome.
 * The additions block takes its own nonce when the caller passes one, so each block has an end
 * marker that no other block shares.
 *
 * @param {object} record - The content of `result.json` or `reap.json`.
 * @param {import('./job-control-status.mjs').DetailedView} view - The job view with its per-call context.
 * @param {string} nonce - The rendering nonce that the shell drew.
 * @param {string} [additionsNonce] - The nonce of the additions block; the rendering nonce by default.
 * @returns {string} The rendered result, ending with a line break.
 */
export const renderResult = (record, view, nonce, additionsNonce = nonce) => {
  if (view.kind === 'gate' && view.source !== 'reap') return renderGateResult(record, view, nonce);
  const added = resultAdditions(record, view);
  const lines = [
    kindRendering(record, view, nonce).trimEnd(),
    '',
    ...added.head,
    ...delegateBlock(added.block, additionsNonce, VIEW_NOTE),
    ...(added.notices.length > 0 ? ['Notices:', ...added.notices.map((notice) => `- ${notice}`)] : []),
  ];
  return `${lines.join('\n')}\n`;
};

/**
 * Renders the result view of one finished job from the records of its folder.
 *
 * The Stop entry records a gate decision beside the result, and the gate view names it.
 *
 * @param {import('./job-control.mjs').JobRecords} records - The records of the job folder.
 * @param {import('./job-control-status.mjs').DetailedView} view - The job view with its per-call context.
 * @param {string} nonce - The rendering nonce that the shell drew.
 * @param {string} additionsNonce - The nonce of the additions block.
 * @returns {string} The rendered result, ending with a line break.
 */
export const renderFinished = (records, view, nonce, additionsNonce) => {
  const record = view.source === 'reap' ? records.reap : records.result && { ...records.result, ...(records.gateDecision ? { gateDecision: records.gateDecision } : {}) };
  return renderResult(record, view, nonce, additionsNonce);
};
