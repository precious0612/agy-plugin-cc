// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Dispatches each named view to the renderer module that owns it, without effects. */

import { renderCancel } from './render-cancel.mjs';
import { renderGateResult } from './render-gate.mjs';
import { renderJobOutcome, renderResult, renderStored, resultPayload } from './render-result.mjs';
import { renderEstimate, renderReview, renderReviewResult, reviewJson } from './render-review.mjs';
import { renderSetup } from './render-setup.mjs';
import { renderJobLine, renderJobStatus, renderStatus, renderWaitNotice, renderWaitProgress } from './render-status.mjs';
import { renderTask, renderTicket } from './render-task.mjs';
import { clean, delegateBlock, oneLine } from './render-text.mjs';
import { renderTransferPreview, renderTransferResult } from './render-transfer.mjs';

/**
 * The renderer of each view. Each view module has one owner; this table is the only place that names them all.
 *
 * Every renderer takes the view model first and the rendering nonce second, when the view has a delegate block.
 */
export const VIEWS = Object.freeze({
  'review-result': renderReviewResult,
  review: renderReview,
  'review-json': reviewJson,
  estimate: renderEstimate,
  ticket: renderTicket,
  task: renderTask,
  status: renderStatus,
  'job-status': renderJobStatus,
  'job-line': renderJobLine,
  'wait-notice': renderWaitNotice,
  'wait-progress': renderWaitProgress,
  result: renderResult,
  'job-outcome': renderJobOutcome,
  cancel: renderCancel,
  setup: renderSetup,
  'gate-result': renderGateResult,
  'transfer-preview': renderTransferPreview,
  'transfer-result': renderTransferResult,
});

/**
 * Renders one named view.
 *
 * @param {keyof typeof VIEWS} name - The view name.
 * @param {...unknown} args - The arguments of the view renderer: its model, then its nonce or other inputs.
 * @returns {string} The rendered text.
 * @throws {Error} When no renderer owns the view name.
 */
export const renderView = (name, ...args) => {
  const renderer = VIEWS[name];
  if (!renderer) throw new Error(`No renderer owns the view ${name}.`);
  return renderer(...args);
};

export {
  clean,
  delegateBlock,
  oneLine,
  renderCancel,
  renderEstimate,
  renderGateResult,
  renderJobLine,
  renderJobOutcome,
  renderJobStatus,
  renderResult,
  renderReview,
  renderReviewResult,
  renderSetup,
  renderStatus,
  renderWaitNotice,
  renderWaitProgress,
  renderStored,
  renderTask,
  renderTicket,
  renderTransferPreview,
  renderTransferResult,
  resultPayload,
  reviewJson,
};
