// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Builds the ReviewResult of a run from its structured output or its response text, without effects. */

import { validate } from './schema-check.mjs';

/**
 * The review that a run returned, checked against the schema that the run sent.
 *
 * File and line values stay verbatim. Every string except `variant`, `targetLabel` and `source` is delegate text.
 *
 * @typedef {object} ReviewResult
 * @property {'review' | 'adversarial-review' | 'gate'} variant - The review variant of the job.
 * @property {string} targetLabel - The plugin text that names the target.
 * @property {'structured_output' | 'response' | null} source - Where the value came from: `structured_output`, the response parsed as JSON, or nowhere.
 * @property {boolean} valid - Whether the value passes the schema check.
 * @property {object | null} payload - The checked value as agy returned it, or null when no value parses.
 * @property {string | null} verdict - The verdict of a valid review, or null.
 * @property {string | null} summary - The summary of a valid review, or null.
 * @property {object[]} findings - The findings of a valid review, ordered from critical to low.
 * @property {string[]} nextSteps - The next steps of a valid review.
 * @property {import('./schema-check.mjs').SchemaError[]} schemaErrors - The first validation errors with their JSON pointers, when the value is invalid.
 * @property {string | null} rawResponse - The raw response, kept when no valid value exists.
 * @property {{finding: number, reason: 'unknown_path' | 'line_order'}[]} locationNotices - The findings whose file names no path of the repository or the diff, or whose `line_end` lies below `line_start`.
 * @property {boolean} schemaEchoDiffers - Whether the schema that the result echoed differs from the sent schema.
 */

// WHY: the result keeps the first errors only, so one broken value cannot fill the record.
const MAX_SCHEMA_ERRORS = 20;
const SEVERITY_ORDER = Object.freeze(['critical', 'high', 'medium', 'low']);
const FENCE = '```';
const NO_VALUE = Object.freeze({ path: '', message: 'The run returned no structured output and no JSON response.' });

const severityRank = (severity) => {
  const rank = SEVERITY_ORDER.indexOf(severity);
  return rank === -1 ? SEVERITY_ORDER.length : rank;
};

const unfenced = (text) => {
  if (!text.startsWith(FENCE) || !text.endsWith(FENCE) || text.length < 2 * FENCE.length) return text;
  const inner = text.slice(FENCE.length, -FENCE.length);
  const firstBreak = inner.indexOf('\n');
  return firstBreak < 0 ? inner : inner.slice(firstBreak + 1);
};

const parseResponse = (response) => {
  if (typeof response !== 'string' || !response.trim()) return undefined;
  const body = unfenced(response.trim());
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Compares two JSON values structurally, ignoring the order of object keys.
 *
 * @param {unknown} left - The first value.
 * @param {unknown} right - The second value.
 * @returns {boolean} True when both values hold the same data.
 */
const sameJson = (left, right) => {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, at) => sameJson(item, right[at]));
  }
  if (isObject(left) || isObject(right)) {
    if (!isObject(left) || !isObject(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
  }
  return left === right;
};

const choose = (runFacts) => {
  if (runFacts?.structuredOutput !== null && runFacts?.structuredOutput !== undefined) {
    return { source: 'structured_output', value: runFacts.structuredOutput };
  }
  const parsed = parseResponse(runFacts?.response ?? runFacts?.responseText ?? null);
  return parsed === undefined ? { source: null, value: null } : { source: 'response', value: parsed };
};

const normalizedPath = (path) => (typeof path === 'string' ? path.replace(/^\.\//, '') : path);

const locationNoticesOf = (findings, knownPaths) => {
  const known = knownPaths ? new Set(knownPaths.map(normalizedPath)) : null;
  return findings.flatMap((finding, at) => [
    ...(known && !known.has(normalizedPath(finding.file)) ? [{ finding: at, reason: 'unknown_path' }] : []),
    ...(Number.isInteger(finding.line_start) && Number.isInteger(finding.line_end) && finding.line_end < finding.line_start ? [{ finding: at, reason: 'line_order' }] : []),
  ]);
};

/**
 * Orders the findings of a review from critical to low and keeps the order of equal severities.
 *
 * @param {object[]} findings - The findings as agy returned them.
 * @returns {object[]} A new array in severity order.
 */
export const orderFindings = (findings) =>
  findings
    .map((finding, at) => ({ finding, at }))
    .sort((left, right) => severityRank(left.finding.severity) - severityRank(right.finding.severity) || left.at - right.at)
    .map(({ finding }) => finding);

/**
 * Builds the ReviewResult of a finished run.
 *
 * The function takes `structured_output`, or else the response parsed as JSON, and records the
 * source. It validates the value against the schema that the run sent, orders valid findings from
 * critical to low, adds location notices and keeps the raw response of an invalid value.
 *
 * @param {import('./agy-events.mjs').RunFacts | null} runFacts - The facts of the run, or null when no agy process started.
 * @param {object | null} schema - The output schema that the run sent.
 * @param {Partial<import('./review-target.mjs').InputPlan> | null} plan - The input plan, for the paths that the location check accepts; without `knownPaths` the check skips unknown paths.
 * @param {{variant?: ReviewResult['variant'], targetLabel?: string}} [meta] - The variant and the target label of the job.
 * @returns {ReviewResult} The review result.
 */
export const buildReviewResult = (runFacts, schema, plan, meta = {}) => {
  const { source, value } = choose(runFacts);
  const errors = source === null ? [NO_VALUE] : validate(schema ?? {}, value);
  const valid = errors.length === 0;
  const findings = valid && Array.isArray(value?.findings) ? orderFindings(value.findings) : [];
  return {
    variant: meta.variant ?? 'review',
    targetLabel: meta.targetLabel ?? '',
    source,
    valid,
    payload: source === null ? null : value,
    verdict: valid ? value.verdict ?? null : null,
    summary: valid ? value.summary ?? null : null,
    findings,
    nextSteps: valid && Array.isArray(value.next_steps) ? value.next_steps : [],
    schemaErrors: errors.slice(0, MAX_SCHEMA_ERRORS),
    rawResponse: valid ? null : runFacts?.responseText ?? runFacts?.response ?? null,
    locationNotices: valid ? locationNoticesOf(findings, plan?.knownPaths ?? null) : [],
    schemaEchoDiffers: Boolean(schema) && runFacts?.schemaEcho !== null && runFacts?.schemaEcho !== undefined && !sameJson(runFacts.schemaEcho, schema),
  };
};
