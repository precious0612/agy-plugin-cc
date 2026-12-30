// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Handles the `review` subcommand: validates the request, prints the estimate or launches the review job, and waits one slice. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parseRawArguments } from '../args.mjs';
import { PLUGIN_ROOT, readPromptTemplate, readSchema } from '../assets.mjs';
import { detect } from '../context.mjs';
import { GitError, collectFacts } from '../git.mjs';
import { waitLaunched } from '../job-wait.mjs';
import { launch, takeFirstRunNotice } from '../launch.mjs';
import { gateLaunch } from '../launch-gate.mjs';
import { renderEstimate, renderLoadDisclosure } from '../render-review.mjs';
import { renderWaitNotice } from '../render-status.mjs';
import { renderStored, resultPayload } from '../render-result.mjs';
import { pruneFolders } from '../review-context.mjs';
import { DEFAULT_LIMITS, estimate, loadDisclosureCounts, resolveReviewTarget } from '../review-target.mjs';
import { SCHEMA_VERSION, checkStateRootArgument } from '../state.mjs';
import { workspaceKey } from '../workspace.mjs';
import { COMMON_VALUES, COMPANION_ENTRY, fail, nonce, rawArgumentsOf, report, reportLaunch, sessionOf, usageError } from './cli-contract.mjs';

/** The argv grammar of `review`. */
export const grammar = Object.freeze({ values: COMMON_VALUES, flags: ['estimate', 'wait', 'background', 'json'] });

/** The grammar of the raw `/agy:review` arguments. */
export const rawGrammar = Object.freeze({
  values: { base: 'ref', scope: ['auto', 'working-tree', 'branch'], model: 'plain' },
  flags: ['wait', 'background'],
});

// WHY: the launcher must return the job id within 5 s, so the file listing for the load disclosure counts gets a bound of its own.
const LISTING_BOUND_MS = 2000;
const PROMPT_ASSETS = Object.freeze({ review: 'review', 'adversarial-review': 'adversarial-review' });

/**
 * The request of one review call after the argument checks.
 *
 * @typedef {object} ReviewCall
 * @property {'review' | 'adversarial-review'} variant - The review variant.
 * @property {{base?: string, scope?: string, model?: string}} flags - The validated raw flags.
 * @property {string} rawText - The raw arguments as the user typed them.
 * @property {string | null} focusText - The focus text of an adversarial review.
 * @property {'estimate' | 'wait' | 'background'} mode - What the call does.
 * @property {(() => void) | null} [consume] - Removes the arguments file after a launch copied its text.
 */

const optionConflicts = (options, inner) => {
  const repeated = ['wait', 'background'].find((flag) => options[flag] && inner[flag]);
  if (repeated) return usageError(`--${repeated} is given twice.`);
  const wait = Boolean(options.wait || inner.wait);
  const background = Boolean(options.background || inner.background);
  if (wait && background) return usageError('Pass --wait or --background, not both.');
  return null;
};

/**
 * Parses the raw arguments of a review call and decides its mode.
 *
 * Without `--wait`, `--background` or `--estimate` the call waits one slice and leaves the job
 * running detached when the slice runs out, as the reference companion runs a review in the foreground.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {string} rawText - The raw arguments.
 * @param {'review' | 'adversarial-review'} variant - The review variant.
 * @returns {{ok: true, call: ReviewCall} | {ok: false, error: import('./cli-contract.mjs').CommandError}} The call, or the usage error.
 */
export const parseReviewCall = (options, rawText, variant) => {
  const parsed = parseRawArguments(rawText, { ...rawGrammar, freeText: true });
  if (!parsed.ok) return parsed;
  const focus = parsed.value.text.trim();
  if (variant === 'review' && focus) return { ok: false, error: usageError('/agy:review takes no focus text. Use /agy:adversarial-review for a review with a focus.') };
  const inner = parsed.value.options;
  const conflict = optionConflicts(options, inner);
  if (conflict) return { ok: false, error: conflict };
  const flags = Object.fromEntries(Object.entries(inner).filter(([name]) => name !== 'wait' && name !== 'background'));
  return { ok: true, call: { variant, flags, rawText, focusText: variant === 'adversarial-review' ? parsed.value.text || null : null, mode: modeOf(options, inner) } };
};

const modeOf = (options, inner) => {
  if (options.estimate) return 'estimate';
  return options.background || inner.background ? 'background' : 'wait';
};

const gitFailure = (error) =>
  error instanceof GitError && error.reason === 'not_a_repository'
    ? usageError('This command must run inside a git repository.')
    : usageError(`git could not read the repository (${error.reason ?? 'git_failed'}).`);

/**
 * Reads the git facts of the working folder and resolves the review target.
 *
 * @param {ReviewCall} call - The review call.
 * @param {{root: string, key: string}} workspace - The workspace of the call.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {Promise<{ok: true, facts: import('../git.mjs').GitFacts, target: import('../review-target.mjs').ReviewTarget, counts: object | null} | {ok: false, error: import('./cli-contract.mjs').CommandError}>} The facts and the target, or the error.
 */
const resolveCall = async (call, workspace, env) => {
  const flags = { scope: call.flags.scope ?? 'auto', base: call.flags.base ?? null };
  try {
    const facts = await collectFacts(workspace.root, flags, DEFAULT_LIMITS, { env, listingTimeoutMs: LISTING_BOUND_MS });
    const resolved = resolveReviewTarget(facts, flags);
    if (!resolved.ok) return resolved;
    return { ok: true, facts, target: resolved.target, counts: facts.fileListComplete ? loadDisclosureCounts(facts.fileList) : null };
  } catch (error) {
    return { ok: false, error: gitFailure(error) };
  }
};


const requestOf = (call, options, env, workspace, target, counts, placement) => ({
  schemaVersion: SCHEMA_VERSION,
  kind: 'review',
  variant: call.variant,
  sessionId: sessionOf(options.session, env),
  flags: call.flags,
  rawArguments: call.rawText,
  target: { scope: call.flags.scope ?? 'auto', base: call.flags.base ?? null, baseRef: target.baseRef ?? null, kind: target.kind, head: target.head, mergeBase: target.mergeBase, label: target.label, empty: target.empty },
  focusText: call.focusText,
  customizationProfile: { user: 'inherit', repo: 'inherit' },
  loadDisclosure: counts,
  model: call.flags.model ?? null,
  effort: null,
  write: false,
  resume: null,
  wait: call.mode === 'wait',
  profile: 'review-read-only',
  workspaceRoot: workspace.root,
  workspaceKey: workspace.key,
  placement,
  createdAt: new Date().toISOString(),
});

const assetsOf = (variant) => [
  { name: `${PROMPT_ASSETS[variant]}.md`, content: readPromptTemplate(PROMPT_ASSETS[variant]) },
  { name: 'boundary-instructions.md', content: readPromptTemplate('boundary-instructions') },
  { name: 'review-output.schema.json', content: `${JSON.stringify(readSchema('review-output'), null, 2)}\n` },
];

const LABELS = Object.freeze({ review: 'review', 'adversarial-review': 'adversarial review' });

/**
 * Runs one review call of either variant: the estimate, or the launch with an optional wait slice.
 *
 * @param {ReviewCall} call - The checked review call.
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {Promise<number>} The exit status.
 */
export const runReviewCall = async (call, options, env) => {
  const json = Boolean(options.json);
  const checked = checkStateRootArgument(options['state-root'], PLUGIN_ROOT);
  if (!checked.ok) return fail(json, checked.error);
  const workspace = workspaceKey(process.cwd());
  const resolved = await resolveCall(call, workspace, env);
  if (!resolved.ok) return fail(json, resolved.error);
  if (call.mode === 'estimate') {
    const sized = estimate(resolved.facts, resolved.counts);
    return report(json, { ok: true, estimate: sized }, renderEstimate(sized));
  }
  const gate = await gateLaunch(call.variant, options, env);
  if (!gate.verdict.ok) return fail(json, gate.verdict.error);
  const workspaceDir = join(gate.root, 'workspaces', workspace.key);
  if (existsSync(workspaceDir)) pruneFolders(workspaceDir);
  const request = requestOf(call, options, env, workspace, resolved.target, resolved.counts, gate.verdict.placement);
  const { jobId, jobDir } = launch({ stateRoot: gate.root, workspace, request, assets: assetsOf(call.variant), companionPath: COMPANION_ENTRY });
  call.consume?.();
  const disclosure = `${renderLoadDisclosure(resolved.counts).join('\n')}\n`;
  const label = LABELS[call.variant];
  if (call.mode === 'background') {
    return reportLaunch(
      json,
      { ok: true, job: { id: jobId, state: 'queued' }, loadDisclosure: resolved.counts },
      `${disclosure}Agy ${label} job ${jobId} started in the background.\nCheck it with: /agy:status ${jobId}\n`,
      gate.root,
      takeFirstRunNotice,
    );
  }
  const waited = await waitLaunched(jobDir, jobId, env);
  if (waited.error) return fail(json, waited.error);
  const { view, records } = waited.observation;
  if (!view.terminal) {
    return reportLaunch(
      json,
      { ok: true, job: view, loadDisclosure: resolved.counts },
      `${disclosure}Agy ${label} job ${jobId} started.\n${renderWaitNotice(view, waited.slice, waited.pollMs)}`,
      gate.root,
      takeFirstRunNotice,
    );
  }
  return reportLaunch(json, { ...resultPayload(view, records), loadDisclosure: resolved.counts }, `${disclosure}${renderStored(records, view, false, nonce())}`, gate.root, takeFirstRunNotice);
};

/**
 * Runs `review`: prints the estimate, or launches one review job and waits one slice unless `--background` asks otherwise.
 *
 * @param {Record<string, string | boolean>} options - The parsed argv options.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {Promise<number>} The exit status.
 */
export const run = async (options, env) => {
  const json = Boolean(options.json);
  if (detect(env).hostKind === 'delegated') return fail(json, { type: 'delegated_run', message: 'A delegated agy run cannot start another job.' });
  const raw = rawArgumentsOf(options, env);
  if (raw.error) return fail(json, raw.error);
  const parsed = parseReviewCall(options, raw.text, 'review');
  if (!parsed.ok) return fail(json, parsed.error);
  return runReviewCall(parsed.call, options, env);
};
