// SPDX-License-Identifier: Apache-2.0
/** @file Renders the candidate parts that a classification notice names: their lines inside the delegate block and the fixed notice text outside it, without effects. */

import { SCOPE_LABELS } from './agy-conflicts.mjs';
import { LIMITS, oneLine } from './render-text.mjs';

// WHY: a user can keep many global rule files, so the block lists a bounded number of candidates.
const CANDIDATE_LIMIT = 20;

/** The fixed text of each candidate notice, built from the count and the fixed scope labels only. */
const CANDIDATE_TEXT = Object.freeze({
  schema_rule_files: (count, scopes) => `Rule files can have changed the output format. Candidates: ${count} (scopes: ${scopes}); the agy output block lists them.`,
  hook_error_candidates: (count, scopes) => `A PreInvocation hook can have ended the run. Candidates: ${count} hooks files (scopes: ${scopes}); the agy output block lists them.`,
});

const candidatesOf = (notice) => (Object.hasOwn(CANDIDATE_TEXT, notice?.id) && Array.isArray(notice.candidates) ? notice.candidates : []);

/**
 * Builds the delegate lines that list the candidate parts of the notices of a classification.
 *
 * Each candidate names its part, its scope and its file label, which can come from configuration,
 * so the lines belong inside the delegate block. The list holds at most 20 candidates and names
 * the count of the rest.
 *
 * @param {import('./outcome.mjs').Notice[] | undefined} notices - The notices of the classification.
 * @returns {string[]} The `Inherited configuration:` section, or no line when no notice names a candidate.
 */
export const candidateLines = (notices) => {
  const candidates = (notices ?? []).flatMap(candidatesOf);
  if (candidates.length === 0) return [];
  const shown = candidates.slice(0, CANDIDATE_LIMIT).map(
    (candidate) => `- Conflict: ${oneLine(candidate.part ?? '', LIMITS.line)} (${oneLine(candidate.scope ?? '', LIMITS.line)}, ${oneLine(candidate.fileLabel ?? 'no file', LIMITS.path)}, candidate)`,
  );
  const rest = candidates.length - shown.length;
  return ['Inherited configuration:', ...shown, ...(rest > 0 ? [`- [${rest} more candidates not shown]`] : [])];
};

/**
 * Builds the fixed notice text of a candidate notice, for the notices outside the delegate block.
 *
 * The text holds the count and the scope labels from the fixed scope list only, never a file label.
 *
 * @param {import('./outcome.mjs').Notice} notice - The notice.
 * @returns {string | null} The text, or null when the notice is no candidate notice.
 */
export const candidateNoticeText = (notice) => {
  if (!Object.hasOwn(CANDIDATE_TEXT, notice?.id)) return null;
  const candidates = candidatesOf(notice);
  const count = Number.isInteger(notice.params?.count) ? notice.params.count : candidates.length;
  const scopes = [...new Set(candidates.map((candidate) => candidate.scope).filter((scope) => SCOPE_LABELS.includes(scope)))];
  return CANDIDATE_TEXT[notice.id](count, scopes.length > 0 ? scopes.join(', ') : 'not recorded');
};
