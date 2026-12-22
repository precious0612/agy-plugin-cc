// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Implements the review job kind: a read-only run in the live repository that returns a schema-valid review. */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { mergeDenials } from './agy-events.mjs';
import { isSandboxedCommand } from './agy-tools.mjs';
import { readPromptTemplate } from './assets.mjs';
import { compare } from './fingerprint.mjs';
import { collectFacts, driftRecord, inlineDiffs } from './git.mjs';
import { renderPrompt } from './prompts.mjs';
import { prepare as prepareFolders, readInline, remove as removeFolders } from './review-context.mjs';
import { dataBlock, guidance } from './review-input.mjs';
import { jobReadPaths } from './review-read-paths.mjs';
import { buildReviewResult } from './review-result.mjs';
import { DEFAULT_LIMITS, inputMode } from './review-target.mjs';
import { renderReview } from './render-review.mjs';
import { createExclusive, readRecord } from './state.mjs';

/**
 * The request of a review job, `workspaces/<key>/jobs/<job id>/request.json`: the base request plus the review fields.
 *
 * The launcher writes it once. Ref names and the focus text are repository or user text.
 * `variant` selects the prompt asset and the focus-text rule. `target` holds the requested scope
 * and base, the base ref that a branch target resolved to, the resolved kind and the pinned HEAD
 * and merge-base commit ids. `focusText` holds the focus of an adversarial review, copied from the
 * arguments file. `customizationProfile` records that the user axis and the repository axis both
 * inherit. `loadDisclosure` holds the counts that the launch output printed, or null when their
 * time bound ran out.
 *
 * @typedef {import('./job-control.mjs').JobRequest & {
 *   variant: 'review' | 'adversarial-review',
 *   target: {scope: 'auto' | 'working-tree' | 'branch', base: string | null, baseRef?: string | null, kind?: 'working-tree' | 'branch', head?: string | null, mergeBase?: string | null, label?: string, empty?: boolean},
 *   focusText?: string | null,
 *   customizationProfile?: {user: 'inherit', repo: 'inherit'},
 *   loadDisclosure?: {hooksFiles: number, mcpConfigFiles: number, pluginManifests: number, pluginFolders: number, agentFiles: number} | null
 * }} ReviewRequest
 */

const REVIEW_SCHEMA_ASSET = 'review-output.schema.json';
const BOUNDARY_ASSET = 'boundary-instructions.md';
const PROMPT_ASSETS = Object.freeze({ review: 'review.md', 'adversarial-review': 'adversarial-review.md' });
// WHY: the review class cap is 30 min, and agy's own print timeout ends the turn 3 min before the cap.
const REVIEW_PRINT_TIMEOUT = '27m';
const NO_FOCUS = 'No extra focus provided.';
const DRIFT_LIST_LIMIT = 100;
const TARGET_LABELS = Object.freeze({
  'working-tree': 'working tree diff',
  branch: 'branch diff against the base ref',
});

/**
 * Whether review runs start the prompt-free `/permissions` probe before the review process.
 *
 * Every review confirms its effective deny rules with one probe before the prompt; the init check runs as well.
 */
export const PERMISSIONS_PROBE = true;

const variantOf = (request) => (request.variant === 'adversarial-review' ? 'adversarial-review' : 'review');
const targetLabel = (request) => TARGET_LABELS[request.target?.kind] ?? TARGET_LABELS['working-tree'];

const realOrSame = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const preparationError = (reason, cause) => {
  // WHY: a git error can quote repository text, so the outcome keeps a fixed label and the detail goes to the worker log only.
  process.stderr.write(`review preparation failed (${reason}): ${cause?.detail || cause?.message || ''}\n`);
  return Object.assign(new Error(`The review could not be prepared (${reason}).`), { failureClass: 'preparation_failed', reason });
};

const readUntracked = async (root, plan) => {
  const results = await Promise.all(plan.inlineUntracked.map(async (entry) => ({ entry, read: await readInline(root, entry.path, plan.limits.untrackedFileBytes) })));
  return {
    texts: results.filter(({ read }) => read.ok).map(({ entry, read }) => ({ path: entry.path, text: read.text })),
    kept: results.filter(({ read }) => read.ok).map(({ entry }) => entry),
    skipped: results.filter(({ read }) => !read.ok).map(({ entry, read }) => ({ path: entry.path, reason: read.reason })),
  };
};

const baseRefOf = (request) => request.target?.baseRef ?? request.target?.base ?? null;

const pinnedTarget = (request) => ({
  scope: request.target?.scope ?? 'auto',
  base: request.target?.base ?? null,
  baseRef: baseRefOf(request),
  kind: request.target?.kind ?? 'working-tree',
  head: request.target?.head ?? null,
  mergeBase: request.target?.mergeBase ?? null,
});

const step = async (reason, action) => {
  try {
    return await action();
  } catch (error) {
    throw preparationError(error?.reason ?? reason, error);
  }
};

const assetText = (job, name) => readFileSync(join(job.dir, 'assets', name), 'utf8');

/**
 * Copies the two rule texts into a review or gate job before selecting its mode.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job that owns the copies.
 * @returns {Readonly<Record<string, string>>} The frozen texts by mode.
 */
export const freezeToolRules = (job) => Object.freeze(Object.fromEntries(['denied', 'sandboxed'].map((mode) => {
  const name = `tool-rules-${mode}`;
  const file = `${name}.md`;
  createExclusive(join(job.dir, 'assets', file), readPromptTemplate(name));
  return [mode, assetText(job, file).trimEnd()];
})));

const promptValues = (job, facts, plan, manifest, nonce, untracked) => {
  const block = dataBlock({ ...facts, inline: { ...(facts.inline ?? {}), untracked: untracked.texts } }, plan.mode, nonce, {
    contextDir: manifest.contextDir,
    patches: manifest.patches,
    stubs: manifest.stubs,
    skipped: manifest.skipped,
  });
  const focus = typeof job.request.focusText === 'string' && job.request.focusText.trim() ? job.request.focusText : NO_FOCUS;
  return {
    TARGET_LABEL: targetLabel(job.request),
    USER_FOCUS: focus,
    REVIEW_COLLECTION_GUIDANCE: guidance(plan.mode),
    ...freezeToolRules(job),
    INPUT_NONCE: nonce,
    BOUNDARY_INSTRUCTIONS: assetText(job, BOUNDARY_ASSET),
    REVIEW_INPUT: block.text,
  };
};

/**
 * Prepares one review job: the first drift record, the git facts, the input plan, the review folders and the prompt values.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @returns {Promise<import('./kinds.mjs').KindSettings>} The run settings.
 * @throws {Error} With the class `preparation_failed` when a git call, a pinned commit or a folder write fails.
 */
const prepareReview = async (job) => {
  const request = job.request;
  const root = request.workspaceRoot;
  const exclude = [realOrSame(job.stateRoot)];
  const before = await step('drift_record_failed', () => driftRecord(root, { exclude }));
  createExclusive(join(job.dir, 'fingerprint.json'), before);
  const facts = await step('git_failed', () => collectFacts(root, pinnedTarget(request), DEFAULT_LIMITS));
  const basePlan = inputMode(facts, DEFAULT_LIMITS);
  const untracked = await step('inline_read_failed', () => readUntracked(root, basePlan));
  const plan = { ...basePlan, inlineUntracked: untracked.kept, skipped: [...basePlan.skipped, ...untracked.skipped] };
  const diffs = plan.mode === 'inline' ? await step('git_failed', () => inlineDiffs(root, facts)) : null;
  const withDiffs = { ...facts, inline: diffs };
  const nonce = randomBytes(12).toString('hex');
  const manifest = await step('context_write_failed', () => prepareFolders(job, withDiffs, plan, nonce));
  const variant = variantOf(request);
  const schemaPath = join(job.dir, 'assets', REVIEW_SCHEMA_ASSET);
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  return {
    permissionProfile: 'review-read-only',
    customizationProfile: 'inherit',
    cwd: root,
    addDirs: manifest.contextDir ? [manifest.contextDir] : [],
    schemaPath,
    templatePath: join(job.dir, 'assets', PROMPT_ASSETS[variant]),
    printTimeout: REVIEW_PRINT_TIMEOUT,
    expectation: { schema },
    initCheck: { profile: 'review-read-only', cwd: root, schema: true },
    ...(PERMISSIONS_PROBE ? { permissionsProbe: true } : {}),
    promptValues: promptValues(job, withDiffs, plan, manifest, nonce, untracked),
    promptRecord: 'text',
    jobFacts: {
      variant,
      workspaceRoot: root,
      contextDir: manifest.contextDir,
      manifest,
      drift: { before, after: null, change: null },
      missingGitProtections: facts.protections.missing,
      dirtyBranchReview: facts.kind === 'branch' && before.status.length > 0,
      knownPaths: plan.knownPaths,
      schema,
    },
  };
};

/**
 * Takes the after-drain facts of a review: the second drift record, the resolved read paths and whether a valid review exists, which the fan-out rule reads.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the run.
 * @returns {Promise<object>} The job facts that the classification reads.
 */
const verifyReview = async (job, facts) => {
  const root = job.request.workspaceRoot;
  const beforePath = join(job.dir, 'fingerprint.json');
  const before = existsSync(beforePath) ? readRecord(beforePath) : null;
  const after = await driftRecord(root, { exclude: [realOrSame(job.stateRoot)] }).catch(() => null);
  const schema = JSON.parse(assetText(job, REVIEW_SCHEMA_ASSET));
  return {
    drift: { before, after, change: before && after ? compare(before.fingerprint, after.fingerprint) : null },
    readPaths: jobReadPaths(job, facts),
    validReviewResult: buildReviewResult(facts, schema, { knownPaths: null }).valid,
  };
};

const pathOfStep = (entry) => entry.path ?? null;

const denialTargets = (facts, sources) => {
  const steps = (facts?.toolSteps ?? []).map((entry) => ({ stepIndex: entry.stepIndex, name: entry.name, path: pathOfStep(entry) }));
  const labels = new Map((sources ?? []).map(({ denial, label }) => [denial, label]));
  const denials = (facts?.denials ?? []).map((denial, index) => ({ ...denial, label: labels.get(index) }));
  return mergeDenials(denials, steps).map(({ allowRule, ...denial }) => denial);
};

const effectTargets = (facts, commandMode) =>
  (facts?.toolSteps ?? [])
    .filter((entry) => entry.toolClass === 'effect' && !isSandboxedCommand(entry, facts.agyVersion, commandMode) && (entry.lastState === 'done' || entry.open))
    .map((entry) => ({ tool: entry.name, target: entry.path, state: entry.open ? 'open' : entry.lastState }));

const LOG_FILES = ['agy-log.txt', 'probe-log.txt', 'probe-denied-log.txt', 'stderr.log', 'events.ndjson', 'worker.log'];

const diagnosticsOf = (facts, jobId) =>
  facts
    ? {
        exit: { code: facts.exit.code, signal: facts.exit.signal },
        status: facts.rawResultStatus,
        finishedReason: facts.finishedReason,
        agyError: facts.agyError,
        softDenyNotices: facts.softDenyNotices ?? [],
        stderrTail: facts.stderrTail ?? '',
        logPaths: LOG_FILES.map((name) => `${jobId}/${name}`),
      }
    : null;

/**
 * Summarizes the drift records of a review or gate job for its stored result.
 *
 * The summary keeps HEAD, the entry count and the time of each record, and the difference with at
 * most 100 paths per list; the counts keep the full list lengths.
 *
 * @param {{before: import('./git.mjs').DriftRecord | null, after: import('./git.mjs').DriftRecord | null, change: ReturnType<typeof compare> | null} | null | undefined} drift - The drift records and their difference.
 * @returns {object | null} The summary, or null without drift records.
 */
export const driftSummary = (drift) =>
  drift
    ? {
        before: drift.before ? { head: drift.before.head, count: drift.before.fingerprint?.count ?? null, takenAt: drift.before.takenAt } : null,
        after: drift.after ? { head: drift.after.head, count: drift.after.fingerprint?.count ?? null, takenAt: drift.after.takenAt } : null,
        change: drift.change
          ? {
              changed: drift.change.changed,
              partial: drift.change.partial,
              added: drift.change.added.slice(0, DRIFT_LIST_LIMIT),
              removed: drift.change.removed.slice(0, DRIFT_LIST_LIMIT),
              modified: drift.change.modified.slice(0, DRIFT_LIST_LIMIT),
              counts: { added: drift.change.added.length, removed: drift.change.removed.length, modified: drift.change.modified.length },
            }
          : null,
      }
    : null;

/**
 * Builds the stored result of a review and its rendering, without effects.
 *
 * @param {import('./kinds.mjs').ResultInput} input - The job, its facts, its outcome and the rendering nonce.
 * @returns {import('./kinds.mjs').KindResult} The payload, the render input and the rendering.
 */
const buildReview = (input) => {
  const { jobId, request, facts, outcome } = input;
  const job = input.jobFacts ?? {};
  const variant = variantOf(request);
  const review = facts ? buildReviewResult(facts, job.schema ?? null, { knownPaths: job.knownPaths ?? null }, { variant, targetLabel: targetLabel(request) }) : null;
  const accepted = review?.valid && outcome.state !== 'failed' && outcome.state !== 'cancelled' ? review.payload : null;
  const message = outcome.message ?? job.preparation?.message;
  const renderInput = {
    jobId,
    variant,
    targetLabel: targetLabel(request),
    outcome: {
      state: outcome.state,
      failureClass: outcome.failureClass,
      ...(outcome.qualifications ? { qualifications: outcome.qualifications } : {}),
      ...(message ? { message } : {}),
    },
    review: accepted,
    refs: request.target?.kind === 'branch' ? { base: baseRefOf(request), head: request.target.head ?? null, mergeBase: request.target.mergeBase ?? null } : null,
    conversationId: facts?.conversationId ?? null,
    agyVersion: facts?.agyVersion ?? null,
    denialCount: facts?.denials.length ?? 0,
    decodeFailures: facts?.decodeFailures ?? 0,
    denials: denialTargets(facts, job.denialSources),
    effectTargets: effectTargets(facts, job.commandMode),
    response: accepted ? null : review?.rawResponse ?? facts?.response ?? null,
    diagnostics: diagnosticsOf(facts, jobId),
    notices: input.notices ?? [],
    workspaceRoot: request.workspaceRoot ?? null,
  };
  return {
    payload: {
      review: accepted,
      reviewResult: review ? { ...review, payload: undefined } : null,
      variant,
      drift: driftSummary(job.drift),
      readPaths: job.readPaths ?? [],
      manifest: job.manifest ? { inputMode: job.manifest.inputMode, counts: job.manifest.counts, stubs: job.manifest.stubs, skipped: job.manifest.skipped, loadDisclosure: job.manifest.loadDisclosure } : null,
      missingGitProtections: job.missingGitProtections ?? [],
      customizationProfile: { user: 'inherit', repo: 'inherit' },
    },
    renderInput,
    rendered: renderReview(renderInput, input.nonce),
  };
};

/** The review kind: a read-only run that returns a schema-valid review. */
export const reviewKind = Object.freeze({
  prepare: prepareReview,
  buildPrompt: (request, template, values, commandMode = 'denied') => {
    const boundary = renderPrompt(values.BOUNDARY_INSTRUCTIONS, { INPUT_NONCE: values.INPUT_NONCE, TOOL_RULES: values[commandMode] });
    return renderPrompt(template, { TARGET_LABEL: targetLabel(request), USER_FOCUS: NO_FOCUS, ...values, BOUNDARY_INSTRUCTIONS: boundary.trimEnd() });
  },
  buildResult: buildReview,
  verify: verifyReview,
  afterTerminal: async (job) => removeFolders(job),
});
