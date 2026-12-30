// SPDX-License-Identifier: Apache-2.0
/** @file Handles the `transfer` subcommand: the preview, the confirm that launches the seed job, and the discard. */

import process from 'node:process';
import { parseRawArguments } from '../args.mjs';
import { text as disclosureText } from '../disclosure.mjs';
import { waitLaunched } from '../job-wait.mjs';
import { takeFirstRunNotice } from '../launch.mjs';
import { renderWaitNotice } from '../render-status.mjs';
import { renderStored, resultPayload } from '../render-result.mjs';
import { renderTransferPreview, renderTransferResult } from '../render-transfer.mjs';
import { confirm, discard, preview, pruneWorkspace } from '../transfer.mjs';
import { workspaceKey } from '../workspace.mjs';
import { gateLaunch } from '../launch-gate.mjs';
import { COMMON_VALUES, fail, nonce, rawArgumentsOf, report, reportLaunch, sessionOf, usageError } from './cli-contract.mjs';

/**
 * The parsed raw `/agy:transfer` arguments. At most one of `confirm` and `discard` is present, and neither combines with `source` or `fresh`.
 *
 * @typedef {object} TransferArguments
 * @property {string} [source] - The transcript path that `--source` names.
 * @property {boolean} [fresh] - Whether `--fresh` asks for a new conversation despite a ledger record.
 * @property {string} [confirm] - The transfer id that `--confirm` names.
 * @property {string} [discard] - The transfer id that `--discard` names.
 */

/**
 * The argv grammar of `transfer`.
 *
 * The confirm and discard ids travel only in the raw arguments, so one path carries them.
 */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['wait', 'json'] });

/** The grammar of the raw `/agy:transfer` arguments that the args file or `--args` carries. */
export const rawGrammar = Object.freeze({ values: { source: 'path', confirm: 'plain', discard: 'plain' }, flags: ['fresh'] });

const combinationProblem = (args) => {
  if (args.confirm !== undefined && args.discard !== undefined) return 'Pass --confirm or --discard, not both.';
  if ((args.confirm !== undefined || args.discard !== undefined) && (args.source !== undefined || args.fresh)) {
    return '--confirm and --discard take only the transfer id.';
  }
  return null;
};

const reuseText = (reuse) => renderTransferResult({ form: 'reuse', reuse }, nonce());

const runPreview = async (call, args, json) => {
  const outcome = await preview(call, { source: args.source ?? null, fresh: Boolean(args.fresh) });
  if (outcome.form === 'error') return fail(json, outcome.error);
  if (outcome.form === 'reuse') return report(json, { ok: true, transfer: { form: 'reuse' }, untrusted: { reuse: outcome.reuse } }, reuseText(outcome.reuse));
  const view = { record: outcome.record, handoffPath: outcome.handoffPath, disclosure: disclosureText('transfer') };
  return report(
    json,
    { ok: true, transfer: { form: 'preview', id: outcome.record.transferId, expiresAt: outcome.record.expiresAt, handoffPath: outcome.handoffPath, counts: outcome.record.counts } },
    renderTransferPreview(view, nonce()),
  );
};

const runConfirm = async (call, transferId, wait, env, json) => {
  const outcome = await confirm(call, transferId);
  if (outcome.form === 'error') return fail(json, outcome.error);
  if (outcome.form === 'reuse') return report(json, { ok: true, transfer: { form: 'reuse' }, untrusted: { reuse: outcome.reuse } }, reuseText(outcome.reuse));
  const { jobId, jobDir } = outcome;
  const takeNotice = call.ports.takeFirstRunNotice ?? takeFirstRunNotice;
  if (!wait) {
    return reportLaunch(json, { ok: true, job: { id: jobId, state: 'queued' } }, `Agy transfer seed job ${jobId} started in the background.\nCheck it with: status --args '${jobId}'\n`, call.stateRoot, takeNotice);
  }
  const waited = await waitLaunched(jobDir, jobId, env);
  if (waited.error) return fail(json, waited.error);
  const { view, records } = waited.observation;
  if (!view.terminal) {
    return reportLaunch(json, { ok: true, job: view }, `Agy transfer seed job ${jobId} started.\n${renderWaitNotice(view, waited.slice, waited.pollMs)}`, call.stateRoot, takeNotice);
  }
  return reportLaunch(json, resultPayload(view, records), renderStored(records, view, false, nonce()), call.stateRoot, takeNotice);
};

const runDiscard = (call, transferId, json) => {
  const outcome = discard(call, transferId);
  if (outcome.form === 'error') return fail(json, outcome.error);
  return report(json, { ok: true, transfer: { form: 'discarded', id: transferId, removed: outcome.removed.length } }, `Transfer ${transferId} discarded: nothing was sent, and its pending files are removed.\n`);
};

/**
 * Runs `transfer`: writes the pending record and handoff on preview, launches the seed job on confirm, or removes the pending files on discard.
 *
 * A confirm with `--wait` waits one slice for the seed job and prints the transfer result, or the
 * line that continues the wait. Every call prunes the workspace first, so expired pending files go.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {Partial<import('../transfer.mjs').TransferPorts> & {takeFirstRunNotice?: typeof takeFirstRunNotice}} [ports] - Replacements of the default ports of the transfer steps and notice marker.
 * @returns {Promise<number>} The exit status.
 */
export const run = async (options, env, ports = {}) => {
  const json = Boolean(options.json);
  // WHY: the gate refuses before the arguments file is consumed, so a refused call leaves the request in place.
  const gate = await gateLaunch('transfer', options, env);
  if (!gate.verdict.ok) return fail(json, gate.verdict.error);
  const raw = rawArgumentsOf(options, env);
  if (raw.error) return fail(json, raw.error);
  const parsed = parseRawArguments(raw.text, rawGrammar);
  if (!parsed.ok) return fail(json, parsed.error);
  const args = parsed.value.options;
  const problem = combinationProblem(args);
  if (problem) return fail(json, usageError(problem));
  const cwd = process.cwd();
  const call = { stateRoot: gate.root, sessionId: sessionOf(options.session, env), workspace: workspaceKey(cwd), cwd, env, nowMs: Date.now(), placement: gate.verdict.placement, ports };
  pruneWorkspace(call);
  if (args.confirm !== undefined) return runConfirm(call, args.confirm, Boolean(options.wait), env, json);
  if (args.discard !== undefined) return runDiscard(call, args.discard, json);
  return runPreview(call, args, json);
};
