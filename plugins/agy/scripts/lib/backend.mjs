// SPDX-License-Identifier: Apache-2.0
/** @file Defines the backend port that separates the job runtime from the agy transport. */

import * as printMode from './backend-print.mjs';
import * as probeMode from './backend-print-probe.mjs';
import * as stopMode from './backend-print-stop.mjs';
import * as policy from './preflight.mjs';

/**
 * One delegated agy run, as the worker requests it.
 *
 * @typedef {object} RunSpec
 * @property {string} jobId - The job id.
 * @property {string} kind - The job kind: review, task, gate or seed.
 * @property {string} cwd - The working folder of agy.
 * @property {string[]} addDirs - The extra folders that agy may read.
 * @property {string} [turnText] - Required after preflight.
 * @property {'sandboxed' | 'denied' | null} [commandMode] - The read-only command policy.
 * @property {ReturnType<typeof printMode.pickInstallation>} [installation] - The installation selected at preflight.
 * @property {string | null} schemaPath - The output schema file, or null.
 * @property {string | null} resume - The conversation id to resume, or null.
 * @property {string} permissionProfile - The permission profile; every RunSpec names one.
 * @property {string} customizationProfile - The customization profile.
 * @property {string} settingsPath - Where the adapter writes the settings overlay.
 * @property {string | null} model - The model, or null for the agy default.
 * @property {string | null} effort - The effort level, or null.
 * @property {string} logPath - The agy log file.
 * @property {string} printTimeout - The print timeout as agy reads it, such as `27m`.
 * @property {boolean} [permissionsProbe] - Whether the worker runs `confirmProfile` before `start`.
 * @property {object | null} [initCheck] - The expectations that the init event must meet before the prompt; absent sends the prompt at once.
 * @property {import('./backend-print-probe.mjs').ProbeFacts | null} [probeFacts] - The facts of the permissions probe that `confirm` reads with the init event.
 * @property {import('./agy-profiles.mjs').UserLists} [userLists] - The user's lists of the preflight read; absent makes the adapter read the lists itself.
 * @property {string} [transport] - The transport that the preflight chose; print mode when absent.
 * @property {import('./supervision.mjs').Bounds | null} [supervision] - The bounds of the job class for the run; the permissions probe reads its startup bound at `startup.boundMs`.
 * @property {{agyPath: string, version: string, identity: object | null}} [spawn] - The facts of the review spawn that the adapter adds before `confirm` judges the init event.
 * @property {import('./state-defaults.mjs').DefaultsView | null} [defaults] - The plugin defaults that the worker read before the spawn; their update hold applies to the run.
 */

/**
 * A started run.
 *
 * @typedef {object} RunHandle
 * @property {string} transport - The transport of the adapter.
 * @property {number} pid - The agy pid.
 * @property {number | null} pgid - The agy process group on POSIX, else null.
 * @property {string} startedAt - The spawn time.
 * @property {string} agyPath - The agy path.
 * @property {string} version - The agy version, or unknown when the binary changed during the spawn.
 * @property {import('./agy-install.mjs').BinaryIdentity | null} identity - The binary identity before the version probe.
 * @property {Promise<{code: number | null, signal: string | null}>} exit - Settles when agy exits.
 * @property {Promise<import('./agy-events.mjs').RunFacts>} facts - Settles after the drain. A RunSpec with `initCheck` adds `promptSent`, `pluginStop` and `confirmation`.
 * @property {import('./process.mjs').ProcessIdentity | null} [processIdentity] - The process identity of agy after the spawn, in print mode.
 * @property {() => import('./backend-print.mjs').RunActivity} [activity] - The supervision view of the live run that the worker reads at each tick, in print mode.
 * @property {(delivery: import('./backend-print-stop.mjs').Delivery) => Promise<{sent: boolean, at: string}>} [deliver] - The signal path of `cancel`, in print mode.
 */

const REQUIRED_FIELDS = ['jobId', 'kind', 'cwd', 'turnText', 'permissionProfile', 'settingsPath', 'logPath', 'printTimeout'];

/**
 * Lists what makes a RunSpec invalid.
 *
 * @param {Partial<RunSpec>} runSpec - The RunSpec.
 * @returns {string[]} The problems; empty for a valid RunSpec.
 */
export const runSpecProblems = (runSpec) => [
  ...REQUIRED_FIELDS.filter((field) => typeof runSpec[field] !== 'string' || runSpec[field] === '').map(
    (field) => `The RunSpec has no ${field}.`,
  ),
  ...(Array.isArray(runSpec.addDirs) ? [] : ['The RunSpec has no addDirs list.']),
];

/**
 * Reports the capabilities of the adapter that the port uses.
 *
 * @returns {Readonly<object>} The capability set of print mode.
 */
export const capabilities = () => printMode.CAPABILITIES;

/**
 * Encodes the stdin text that a run sends, so the worker can record it first.
 *
 * @param {RunSpec} runSpec - The RunSpec.
 * @returns {string} The stdin text.
 */
export const encodeTurn = (runSpec) => printMode.encodeTurn(runSpec);

/**
 * Starts a run through the adapter that serves the RunSpec.
 *
 * @param {RunSpec} runSpec - The RunSpec.
 * @param {(event: import('./agy-events.mjs').AgentEvent | {kind: 'decode_failure', raw: string} | {kind: 'ledger', entry: import('./state-containment.mjs').LedgerEntry}) => void} onEvent - Receives every AgentEvent in arrival order, and each new descendant of agy as a `ledger` event that the worker appends to `descendants.ndjson`.
 * @returns {Promise<RunHandle>} The handle of the running agy process.
 * @throws {Error} When the RunSpec is invalid, or the adapter cannot start agy.
 */
export const start = async (runSpec, onEvent) => {
  const problems = runSpecProblems(runSpec);
  if (problems.length > 0) throw new printMode.AdapterError('invalid_run_spec', problems.join(' '));
  return printMode.start(runSpec, onEvent);
};

/**
 * Takes the inventory of the configuration that a run inherits.
 *
 * @param {RunSpec} runSpec - The RunSpec.
 * @param {Record<string, string | undefined>} env - The environment of the worker.
 * @returns {{record: object, userLists: import('./agy-profiles.mjs').UserLists}} The inheritance record and the user's lists.
 */
export const inventory = (runSpec, env) => policy.inventory(runSpec, env);

/**
 * Derives the conflict facts that refuse a job before any agy process.
 *
 * @param {RunSpec} runSpec - The RunSpec.
 * @param {object} record - The inheritance record.
 * @returns {object[]} The conflict facts.
 */
export const preflight = (runSpec, record) => policy.preflight(runSpec, record);

/**
 * Reports, per adapter, the needs that it covers.
 *
 * @param {RunSpec} runSpec - The RunSpec.
 * @param {object} record - The inheritance record.
 * @returns {object[]} The offers.
 */
export const offers = (runSpec, record) => policy.offers(runSpec, record);

/**
 * Runs the prompt-free permissions probe of a run before its prompt.
 *
 * A failed probe check throws, so the worker starts no review process and the job fails closed.
 *
 * @param {RunSpec} runSpec - The RunSpec.
 * @returns {Promise<import('./backend-print-probe.mjs').ProbeFacts>} The probe facts of a passed check.
 * @throws {import('./backend-error.mjs').AdapterError} With the class `profile_unconfirmed` or a startup class when the probe check fails.
 */
export const confirmProfile = (runSpec) => probeMode.confirmProfile(runSpec);

/**
 * Stops a live run by one method of the stop plan.
 *
 * @param {RunHandle} handle - The handle of the live run.
 * @param {'protocol' | 'interrupt' | 'interrupt-leader' | 'terminate' | 'kill'} method - The stop method; `interrupt-leader` signals agy's own process only, as the first step of a startup stop.
 * @returns {Promise<{sent: boolean, at: string}>} Whether the signal reached the run.
 */
export const cancel = (handle, method) => stopMode.cancel(handle, method);

/**
 * Stops a recorded run whose worker is gone, after the identity and provenance checks.
 *
 * @param {import('./backend-print-stop.mjs').RunRecord} runRecord - The recorded run.
 * @param {'interrupt' | 'terminate' | 'kill'} method - The stop method.
 * @returns {Promise<{signals: object[], failures: object[]}>} The signals sent and the failed checks.
 */
export const stopRecorded = (runRecord, method) => stopMode.stopRecorded(runRecord, method);

/**
 * Judges whether a live process is the agy process of a recorded run.
 *
 * @param {import('./backend-print-stop.mjs').RunRecord} runRecord - The recorded run.
 * @param {{pid: number, startedAt: string, command: string, commandLine?: string}} process - The identity of the live process; the provenance check matches the `--log-file` path of the run against its command line.
 * @returns {boolean} True when the identity matches.
 */
export const isRunProcess = (runRecord, process) => stopMode.isRunProcess(runRecord, process);
