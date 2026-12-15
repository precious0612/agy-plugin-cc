// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Handles the `result` subcommand: renders one finished job again from its records with a fresh nonce. */

import { parseRawArguments } from '../args.mjs';
import { withTiming } from '../job-control-status.mjs';
import { renderResult, resultPayload } from '../render-result.mjs';
import { COMMON_VALUES, fail, nonce, openForRead, rawArgumentsOf, report, usageError } from './cli-contract.mjs';
import { PROVIDERS, callOf, jobJson, readViews, withNotices } from './status.mjs';

/** The argv grammar of `result`. */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['json', 'inject'] });

/** The grammar of the raw `/agy:result` arguments. */
export const rawGrammar = Object.freeze({ positionals: 1 });

const INJECT = Object.freeze({ inject: true });

const chooseFinished = (scan, reference, providers) => {
  const selection = providers.select(scan.views, scan.lineage, reference, 'result');
  if (!selection.ok) return selection;
  const [view] = selection.jobs;
  if (!view.terminal) return { ok: false, error: usageError(`Job ${view.id} has not finished. Check /agy:status ${view.id}.`) };
  return { ok: true, view: withTiming(withNotices(view, selection.notices), Date.now()) };
};

const rendering = (entry, view) => {
  const { records } = entry.observation;
  // WHY: the Stop entry records a gate decision beside the result, and the gate view names it.
  const record = view.source === 'reap' ? records.reap : records.result && { ...records.result, ...(records.gateDecision ? { gateDecision: records.gateDecision } : {}) };
  return renderResult(record, view, nonce(), nonce());
};

/**
 * Runs `result --inject`: the newest terminal job of the lineage for the argument-free `!` line of the command body.
 *
 * Gate jobs never become this default choice. The inject form only reads: it writes no
 * `reap.json` and starts no reaper. It exits 0 on every path and prints each error as text,
 * because a non-zero exit of a `!` line aborts the whole command. Any job id, `--args` or
 * `--args-file` prints a usage text. The output starts with the line `Newest finished job: <job id>`,
 * which tells the command body that the text is a result report.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {import('./status.mjs').ViewProviders} [providers] - The providers of the views.
 * @returns {Promise<number>} The exit status 0.
 */
export const runInject = async (options, env, providers = PROVIDERS) => {
  try {
    if (['args', 'args-file'].some((name) => options[name] !== undefined)) return fail(false, usageError('result --inject takes no arguments and no job id.'), INJECT);
    const opened = openForRead(options);
    if (!opened.ok) return fail(false, opened.error.missing ? usageError('No job has run yet.') : opened.error, INJECT);
    const scan = await readViews(opened.root, callOf(options, env, Date.now(), false, null), providers);
    const chosen = chooseFinished(scan, null, providers);
    if (!chosen.ok) return fail(false, chosen.error, INJECT);
    return report(false, null, `Newest finished job: ${chosen.view.id}\n\n${rendering(scan.entries.get(chosen.view.id), chosen.view)}`);
  } catch (error) {
    return fail(false, { type: 'internal_error', message: String(error?.message ?? error) }, INJECT);
  }
};

/**
 * Runs `result`: renders the named job, or the newest finished job of the session lineage.
 *
 * The default choice uses the bounded scan. A checked reference can reach any matching folder in the workspace.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {import('./status.mjs').ViewProviders} [providers] - The providers of the views.
 * @returns {Promise<number>} The exit status.
 * @throws {Error} When the state scan or a provider fails unexpectedly.
 */
export const run = async (options, env, providers = PROVIDERS) => {
  if (options.inject) return runInject(options, env, providers);
  const json = Boolean(options.json);
  const startedMs = Date.now();
  const raw = rawArgumentsOf(options, env);
  if (raw.error) return fail(json, raw.error);
  const parsed = parseRawArguments(raw.text, rawGrammar);
  if (!parsed.ok) return fail(json, parsed.error);
  const [reference = null] = parsed.value.positionals;
  const referenceError = reference ? providers.checkReference(reference) : null;
  if (referenceError) return fail(json, referenceError);
  const opened = openForRead(options);
  if (!opened.ok) return fail(json, opened.error.missing ? usageError('No job has run yet.') : opened.error);
  const scan = await readViews(opened.root, callOf(options, env, startedMs, true, reference), providers);
  const chosen = chooseFinished(scan, reference, providers);
  if (!chosen.ok) return fail(json, chosen.error);
  const entry = scan.entries.get(chosen.view.id);
  return report(json, resultPayload(jobJson(chosen.view), entry.observation.records), rendering(entry, chosen.view));
};
