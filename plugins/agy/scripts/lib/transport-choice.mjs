// SPDX-License-Identifier: Apache-2.0
/** @file Holds the needs of each job class and chooses the adapter whose offers cover them, without effects. */

/**
 * What a job class needs from a transport.
 *
 * The review classes, read-only tasks and seeds need deny rules that beat the user's allow rules,
 * which only the print-mode overlay offers. A write task prefers protocol cancel, which only an ACP
 * adapter with a verified transport-table entry would offer.
 *
 * @typedef {object} TransportNeeds
 * @property {string} jobClass - The job class: review, gate, task-write, task-read-only or seed.
 * @property {string[]} [required] - The capability names that an adapter must cover, such as `settingsOverlay`, `outputSchema` or `permissionsProbe`.
 * @property {string[]} [preferred] - The capability names that make an adapter preferred when it covers every required need, such as `protocolCancel`.
 */

/**
 * What one adapter offers to the run of a job.
 *
 * @typedef {object} Offer
 * @property {'print' | 'acp'} transport - The transport of the adapter.
 * @property {string[]} covers - The capability names that the adapter covers for this run.
 * @property {{need: string, reason: string}[]} gaps - Each need that the adapter does not cover, with the reason, such as the absence of a verified transport-table entry.
 */

// WHY: every class needs deny rules that beat the user's allow rules, and only a settings overlay gives them.
const READ_ONLY_NEEDS = Object.freeze(['settingsOverlay', 'slashSuppression', 'initFacts']);
const REVIEW_NEEDS = Object.freeze([...READ_ONLY_NEEDS, 'outputSchema', 'permissionsProbe']);

/** The capability names that each job class requires, before the needs of its request. */
export const CLASS_NEEDS = Object.freeze({
  review: REVIEW_NEEDS,
  gate: REVIEW_NEEDS,
  'task-read-only': READ_ONLY_NEEDS,
  seed: Object.freeze([...READ_ONLY_NEEDS, 'permissionsProbe']),
  'task-write': Object.freeze([...READ_ONLY_NEEDS, 'tokenUsage']),
});

const requestNeeds = (request) => [
  ...(request?.resume ? ['resume'] : []),
  ...(request?.model ? ['model'] : []),
  ...(request?.effort ? ['effort'] : []),
  ...(request?.terminalSandbox ? ['terminalSandbox'] : []),
];

/**
 * Names what the job class of a request needs from a transport.
 *
 * A write task adds the needs of its request (resume, model, effort and the terminal-sandbox
 * option) and prefers protocol cancel. An unknown class needs nothing beyond print mode.
 *
 * @param {string} jobClass - The job class.
 * @param {object} request - The content of `request.json`.
 * @returns {TransportNeeds} The needs.
 */
export const needs = (jobClass, request) => {
  const base = CLASS_NEEDS[jobClass] ?? [];
  if (jobClass !== 'task-write') return { jobClass, required: [...base], preferred: [] };
  return { jobClass, required: [...base, ...requestNeeds(request)], preferred: ['protocolCancel'] };
};

/**
 * Chooses the transport of a run.
 *
 * Every job class runs in print mode until a verified transport-table entry and an ACP channel for
 * write tasks exist, so the choice is print mode for every need and every offer.
 *
 * @param {TransportNeeds} needed - The needs of the job class.
 * @param {Offer[]} offered - The offers of each adapter.
 * @returns {'print'} The chosen transport.
 */
export const choose = (needed, offered) => 'print';
