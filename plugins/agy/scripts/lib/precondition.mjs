// SPDX-License-Identifier: Apache-2.0
/** @file Checks an independent verdict that an installation can demand before a step: who signed it, and that it is about exactly this work, now. */

import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson } from './canonical.mjs';
import { refuse } from './refusal.mjs';
import { versionOf } from './submission.mjs';

/**
 * A verdict with its signature over the canonical JSON of the payload.
 *
 * @typedef {object} Verdict
 * @property {{result: string, operation: string, target: string, version: string, scope: string, issuedAt: number, expiresAt: number}} payload - What was judged, and with which result.
 * @property {string} signature - The Ed25519 signature in base64.
 */

const signedBy = (key, { payload, signature }) => {
  try {
    const publicKey = createPublicKey(key);
    // WHY: another kind of key would let the verification choose a weaker method.
    return publicKey.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(canonicalJson(payload)), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
};

/**
 * Finds the reason why a demanded verdict does not open the step.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form that is about to run.
 * @param {Verdict | null} verdict - The verdict that the caller supplied.
 * @param {readonly string[] | null} keys - The public keys that the installation trusts for this step, or null when it demands no verdict.
 * @param {number} now - The time in milliseconds.
 * @returns {import('./refusal.mjs').Refusal | null} The refusal, or null when the step is open.
 */
export const verdictProblem = (form, verdict, keys, now) => {
  if (keys === null) return null;
  if (!verdict) return refuse('precondition_missing', 'The installation demands an independent verdict for this step.');
  if (!Array.isArray(keys) || !keys.some((key) => signedBy(key, verdict))) return refuse('precondition_untrusted', 'No trusted key has signed this verdict.');
  const { result, operation, target, version, scope, issuedAt, expiresAt } = verdict.payload ?? {};
  const dated = Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt);
  if (!dated || now < issuedAt || now >= expiresAt) return refuse('precondition_expired', 'The verdict is not valid at this time.');
  const wanted = versionOf(form);
  if (operation !== form.operation || target !== form.workspace || version !== wanted.version || scope !== wanted.scope) {
    return refuse('precondition_mismatch', 'The verdict is about another operation, target, content or scope.');
  }
  return result === 'passed' ? null : refuse('precondition_failed', 'The verdict does not say that the work may go on.');
};
