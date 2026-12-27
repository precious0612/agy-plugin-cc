// SPDX-License-Identifier: Apache-2.0
/** @file Judges from what agy itself reported whether a run gave its answer, and names the one fault that keeps the answer from counting. */

import { validate } from './schema-check.mjs';

// WHY: only these reasons have a known meaning; any other value means that agy stopped for a reason that nobody here can judge.
const KNOWN_REASONS = new Set(['interrupted', 'print_timeout', 'error']);

const faultOfEnd = ({ exit, resultStatus, finishedReason, agyError }) => {
  if (finishedReason === 'interrupted' || resultStatus === 'interrupted' || resultStatus === 'cancelled' || exit.signal) return 'interrupted';
  if (finishedReason === 'print_timeout') return 'timeout';
  if (exit.code === 2) return 'usage_error';
  if (exit.spawnError || exit.code !== 0 || agyError || finishedReason === 'error' || resultStatus === 'error') return 'agent_error';
  return resultStatus !== 'success' || (finishedReason !== null && !KNOWN_REASONS.has(finishedReason)) ? 'incomplete_run' : null;
};

const isWithoutAnswer = ({ response, structuredOutput }) => structuredOutput === null && (response ?? '').trim() === '';

/**
 * Finds what keeps the answer of a run from counting.
 *
 * An answer counts only when agy ended by itself and reported success, when it was denied nothing,
 * when the answer fits the demanded form, and when there is one. The first of these that does not
 * hold is the fault.
 *
 * @param {import('./agy-events.mjs').RunFacts} facts - What agy reported.
 * @param {object | null} schema - The form that the answer must fit, or null for none.
 * @returns {string | null} The fault, or null when the answer counts.
 */
export const faultOf = (facts, schema) => {
  const { denials, structuredOutput } = facts;
  const ofEnd = faultOfEnd(facts);
  if (ofEnd !== null) return ofEnd;
  if (denials.length > 0) return 'soft_denied';
  if (schema !== null && (structuredOutput === null || validate(schema, structuredOutput).length > 0)) return 'schema_invalid';
  return isWithoutAnswer(facts) ? 'no_answer' : null;
};
