// SPDX-License-Identifier: Apache-2.0
/** @file Registers the handler of each job kind and defines the interface that every kind handler implements. */

import { gateKind } from './kind-gate.mjs';
import { reviewKind } from './kind-review.mjs';
import { seedKind } from './kind-seed.mjs';
import { taskKind } from './kind-task.mjs';

/**
 * The job folder and request that a kind handler works on.
 *
 * @typedef {object} JobContext
 * @property {string} id - The job id.
 * @property {string} dir - The job folder.
 * @property {object} request - The content of `request.json`.
 * @property {string} stateRoot - The opened state root.
 */

/**
 * The per-kind run settings that `prepare` returns. The worker copies them into the RunSpec.
 *
 * The optional fields stay absent until the package that owns them sets them in its kind handler;
 * an absent field keeps the walking-skeleton behaviour of the worker and the adapter.
 *
 * @typedef {object} KindSettings
 * @property {string} permissionProfile - The permission profile of the run.
 * @property {string} customizationProfile - The customization profile of the run.
 * @property {string} cwd - The working folder of agy.
 * @property {string[]} addDirs - The extra folders that agy may read.
 * @property {string | null} schemaPath - The output schema file, or null.
 * @property {string} [template] - Template text already loaded by the handler.
 * @property {string} templatePath - The prompt template copy in the job folder.
 * @property {string} [printTimeout] - The print timeout that the kind names; the worker takes the turn limit of the bounds in force, so the turn limit and the backstop share one source.
 * @property {import('./outcome.mjs').Expectation} expectation - What a successful run returns.
 * @property {boolean} [permissionsProbe] - Whether the worker runs the prompt-free `/permissions` probe before the run.
 * @property {object | null} [initCheck] - The expectations that the init event must meet before the adapter sends the prompt.
 * @property {string | null} [mode] - The agy `--mode` value that the profile pins, such as `accept-edits`; never `auto`.
 * @property {object} [jobFacts] - Kind facts that the outcome rules read, such as an input bound that cut the target.
 * @property {Record<string, string>} [promptValues] - Values that `prepare` computed for the template, passed to `buildPrompt` as its third argument.
 * @property {'text' | 'digest'} [promptRecord] - How the job folder records sent text: the full text, or only its length and SHA-256 digest in `prompt.ndjson` and in the `user_input` step of `events.ndjson`.
 * @property {{kind: string, key: string}[]} [leases] - The leases that the worker takes before the spawn and releases after containment, such as the transfer lease of a seed job.
 */

/**
 * The stored result of a kind.
 *
 * @typedef {object} KindResult
 * @property {object} payload - The kind-specific result, such as the review; its keys join `result.json`.
 * @property {object | null} renderInput - The values that a later rendering of the result needs.
 * @property {string} rendered - The rendered text for Claude.
 */

/**
 * The input of `buildResult`.
 *
 * @typedef {object} ResultInput
 * @property {string} jobId - The job id.
 * @property {object} request - The content of `request.json`.
 * @property {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run, or null when no agy process started.
 * @property {import('./outcome.mjs').Outcome} outcome - The classified outcome.
 * @property {string} nonce - The rendering nonce that the worker drew.
 * @property {import('./outcome.mjs').Notice[]} [notices] - The notices of the classification.
 * @property {object} [jobFacts] - The job facts that the classification read, `verify` and `beforeResult` additions included.
 * @property {import('./outcome.mjs').Expectation} [expectation] - The expectation of the kind settings, with the schema that the run sent.
 */

/**
 * The interface that every job kind implements: review, task, gate and seed.
 *
 * `prepare` holds the per-kind effects before the run. `buildPrompt` and `buildResult` are pure.
 * The optional hooks run in this order: `onEvent` for each event of the run, `verify` after the
 * drain and before the classification, `beforeResult` after the classification and before
 * `result.json`, and `afterTerminal` after the terminal state.
 *
 * @typedef {object} KindHandler
 * @property {(job: JobContext) => Promise<KindSettings>} prepare - Prepares the job folder and returns the run settings.
 * @property {(request: object, template: string, values: Record<string, string>, commandMode: 'denied' | 'sandboxed' | null) => string} buildPrompt - Renders the turn text from the request, the template and the prompt values of `prepare`.
 * @property {(input: ResultInput) => KindResult} buildResult - Builds the stored result and its rendering.
 * @property {(job: JobContext, event: object) => void} [onEvent] - Records a per-kind fact of one event as it arrives, such as the post-write digest of a DONE write step.
 * @property {(job: JobContext, facts: import('./agy-events.mjs').RunFacts) => Promise<object>} [verify] - Takes the after-drain facts, such as the second drift record, and returns job facts for the classification.
 * @property {(job: JobContext) => Promise<object>} [afterLeases] - Runs a check that needs a kind lease once the worker holds it, before the run slot; its object joins the job facts, and an error with a `failureClass` ends the job as a preparation failure.
 * @property {(job: JobContext, classification: import('./outcome.mjs').Classification, facts: import('./agy-events.mjs').RunFacts | null) => Promise<object | void>} [beforeResult] - Writes the per-kind records that must exist before `result.json`, such as the next ledger record; a returned object joins the job facts of `buildResult`.
 * @property {(job: JobContext, outcome: import('./outcome.mjs').Outcome) => Promise<void>} [afterTerminal] - Runs the per-kind cleanup after the terminal state.
 */

const unsupportedKind = (kind) =>
  Object.freeze({
    prepare: async () => {
      throw Object.assign(new Error(`The job kind ${kind} is not available in this plugin version.`), { failureClass: 'capability_missing' });
    },
    buildPrompt: (request, template, values, commandMode) => {
      throw Object.assign(new Error(`The job kind ${kind} has no prompt in this plugin version.`), { failureClass: 'capability_missing' });
    },
    buildResult: ({ jobId, outcome }) => ({
      payload: {},
      renderInput: null,
      rendered: `Job ${jobId}: ${outcome.state} (${outcome.failureClass}). ${outcome.message ?? ''}`.trimEnd() + '\n',
    }),
  });

/** The handler of every job kind. Each handler module has one owner. */
export const KIND_HANDLERS = Object.freeze({
  review: reviewKind,
  task: taskKind,
  gate: gateKind,
  seed: seedKind,
});

/**
 * Returns the handler of a job kind.
 *
 * @param {string} kind - The job kind of `request.json`.
 * @returns {KindHandler} The registered handler, or a handler that fails the job with `capability_missing` for an unknown kind.
 */
export const handlerFor = (kind) => (Object.hasOwn(KIND_HANDLERS, kind) ? KIND_HANDLERS[kind] : unsupportedKind(kind));
