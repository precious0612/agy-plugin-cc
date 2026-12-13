// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Renders the cancel view of one job, without effects. */

import { ownerText, stateText } from './render-status.mjs';

/**
 * A job view after the cancel chain, with the path that the chain took and the per-call context.
 *
 * `requested` means that this call created `cancel.json`, or the folder of a consumed ticket with
 * its cancelled terminal record. `repeated` means that the record existed before the call.
 * `finished` means that a terminal state predates the record. `revoked` means that the call revoked
 * a pending ticket before its launch.
 *
 * @typedef {import('./job-control.mjs').JobView & {cancelPath: 'requested' | 'repeated' | 'finished' | 'revoked', context: import('./job-control-status.mjs').ViewContext, kindLabel?: string}} CancelView
 */

const firstLine = (view, kind) => {
  if (view.cancelPath === 'revoked') return `Ticket ${view.id} revoked before its launch.`;
  if (view.cancelPath === 'finished') return `Job ${view.id} had finished before the cancel: ${stateText(view)}.`;
  if (view.cancelPath === 'repeated') return `Cancel already requested for ${view.id} (${kind}). State: ${stateText(view)}. Phase: ${view.phase ?? 'stopping'}.`;
  return `Cancel requested for ${view.id} (${kind}). Phase: stopping.`;
};

/**
 * Renders the report of one cancel request: the job, its state after the request and the next step.
 *
 * The report never claims a stop before the stop owner records it, so a requested cancel points
 * to `/agy:status <job id>` for the terminal state.
 *
 * @param {CancelView} view - The job view after the cancel chain.
 * @returns {string} The rendered report, ending with a line break.
 */
export const renderCancel = (view) => {
  const kind = view.kindLabel ?? view.kind;
  const pointer = view.cancelPath === 'revoked' || view.cancelPath === 'finished' ? [] : [`Check /agy:status ${view.id} for the terminal state.`];
  const notices = view.context.notices;
  const lines = [
    '# Cancel',
    firstLine(view, kind),
    `Owner: ${ownerText(view.context)}`,
    ...pointer,
    ...(notices.length > 0 ? ['Notices:', ...notices.map((notice) => `- ${notice}`)] : []),
  ];
  return `${lines.join('\n')}\n`;
};
