// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Handles the `result` subcommand: renders one finished job again from its records with a fresh nonce. */

import { parseRawArguments } from '../args.mjs';
import { withTiming } from '../job-control-status.mjs';
import { renderFinished, resultPayload } from '../render-result.mjs';
import { inLineage } from '../session-links.mjs';
import { COMMON_VALUES, fail, nonce, openForRead, rawArgumentsOf, report, usageError } from './cli-contract.mjs';
import { PROVIDERS, callOf, jobJson, readViews, withNotices } from './status.mjs';

/** The argv grammar of `result`. */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['json', 'inject'] });

/** The grammar of the raw `/agy:result` arguments. */
export const rawGrammar = Object.freeze({ flags: ['json'], positionals: 1 });

const INJECT = Object.freeze({ inject: true });
const QUERY = Object.freeze({ query: true });

const chooseFinished = (scan, reference, providers) => {
  if (scan.error) return { ok: false, error: scan.error };
  const selection = providers.select(scan.views, scan.lineage, reference, 'result');
  if (!selection.ok) return selection;
  const [view] = selection.jobs;
  if (!view.terminal) return { ok: false, error: usageError(`Job ${view.id} has not finished. Check /agy:status ${view.id}.`) };
  return { ok: true, view: withTiming(withNotices(view, selection.notices), Date.now()) };
};

const rendering = (entry, view) => renderFinished(entry.observation.records, view, nonce(), nonce());

const newerUnrecordedNotice = (scan, chosen) => {
  const ids = scan.views
    .filter((view) => view.kind !== 'gate' && view.reapPending && view.createdMs > chosen.createdMs && inLineage(view.id, view.sessionId, scan.lineage))
    .map(({ id }) => id);
  return ids.length > 0 ? `Newer jobs ended without a recorded result: ${ids.join(', ')}.` : null;
};

/**
 * Runs `result --inject`: the newest terminal job of the lineage for the argument-free `!` line of the command body.
 *
 * Gate jobs never become this default choice. The inject form only reads: it writes no `reap.json`
 * and starts no reaper. It exits 0 on every path and prints each error
 * as text, because a non-zero exit of a `!` line aborts the whole command. Any job id, `--args` or
 * `--args-file` prints a usage text. A notice about newer unrecorded ends, if any, comes before
 * the `Newest finished job: <job id>` line and gives the normal result line a chance to record them.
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
    const scan = await readViews(opened.root, callOf(options, env, Date.now(), false, null), providers, QUERY);
    const chosen = chooseFinished(scan, null, providers);
    if (!chosen.ok) return fail(false, chosen.error, INJECT);
    const notice = newerUnrecordedNotice(scan, chosen.view);
    return report(false, null, `${notice ? `${notice}\n` : ''}Newest finished job: ${chosen.view.id}\n\n${rendering(scan.entries.get(chosen.view.id), chosen.view)}`);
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
  const startedMs = Date.now();
  const raw = rawArgumentsOf(options, env, { deferRefusedWrite: true });
  if (raw.error) return fail(Boolean(options.json), raw.error);
  const parsed = parseRawArguments(raw.text, rawGrammar);
  if (!parsed.ok) return fail(Boolean(options.json), parsed.error);
  const json = Boolean(options.json || parsed.value.options.json);
  const [reference = null] = parsed.value.positionals;
  const referenceError = reference ? providers.checkReference(reference) : null;
  if (referenceError) return fail(json, referenceError);
  const opened = openForRead(options);
  if (!opened.ok) return fail(json, opened.error.missing ? usageError('No job has run yet.') : opened.error);
  const scan = await readViews(opened.root, callOf(options, env, startedMs, true, reference), providers, QUERY);
  const chosen = chooseFinished(scan, reference, providers);
  if (!chosen.ok) return fail(json, chosen.error);
  const entry = scan.entries.get(chosen.view.id);
  const { records } = entry.observation;
  const notice = reference === null ? newerUnrecordedNotice(scan, chosen.view) : null;
  const payload = resultPayload(jobJson(chosen.view), records);
  const text = rendering(entry, chosen.view);
  return report(json, notice ? { ...payload, unrecordedNotice: notice } : payload, notice ? `${notice}\n\n${text}` : text);
};
