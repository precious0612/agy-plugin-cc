// SPDX-License-Identifier: Apache-2.0
/** @file Decides from the records of a sealed form whether one action may start now. A notice, a receipt and an approval never stand in for each other. */

import { verdictProblem } from './precondition.mjs';
import { headOf } from './record-chain.mjs';
import { refuse } from './refusal.mjs';
import { isIntact } from './submission.mjs';

/** How long a notice must have been on its way before the action starts, in milliseconds. */
export const NOTICE_MS = 3000;

/** How often a notice must have been sent, because a host can miss a single message. */
export const NOTICE_MESSAGES = 3;

/** How far the first and the last message must lie apart, because a host can miss a burst as a whole. */
export const NOTICE_SPREAD_MS = 1500;

/** How old the last message of a notice may be. */
export const NOTICE_FRESH_MS = 10_000;

/** How long an approval holds. */
export const APPROVAL_MS = 600_000;

const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isAction = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 1;

/**
 * One record on a sealed form. A start and a cancel also name the task and the attempt, so the same
 * attempt cannot start again under a form that was sealed anew.
 *
 * @typedef {{form: string} & (
 *   {kind: 'notice', action: string, firstAt: number, lastAt: number, messages: number}
 *   | {kind: 'receipt', action: string, at: number}
 *   | {kind: 'approval', source: 'native_prompt', at: number}
 *   | {kind: 'release', task: string, attempt: number, action: string, at: number}
 *   | {kind: 'cancel', task: string, attempt: number, at: number}
 * )} FormRecord
 */

const FIELDS = new Map(Object.entries({
  notice: { action: isAction, firstAt: isTime, lastAt: isTime, messages: isCount },
  receipt: { action: isAction, at: isTime },
  // WHY: the list of sources is closed, so no text of a model, a log or another program can ever count as an approval.
  approval: { source: (value) => value === 'native_prompt', at: isTime },
  release: { task: isDigest, attempt: isCount, action: isAction, at: isTime },
  cancel: { task: isDigest, attempt: isCount, at: isTime },
}));

const isRecord = (record) => {
  const fields = FIELDS.get(record?.kind);
  if (fields === undefined || !isDigest(record.form)) return false;
  return Object.keys(record).length === Object.keys(fields).length + 2 && Object.entries(fields).every(([name, fits]) => fits(record[name]));
};

const isWhole = ({ head, records }) => Array.isArray(records) && Array.from(records).every(isRecord) && headOf(records) === head;

const announces = ({ firstAt, lastAt, messages }, now) =>
  messages >= NOTICE_MESSAGES && lastAt - firstAt >= NOTICE_SPREAD_MS && lastAt <= now && now - firstAt >= NOTICE_MS && now - lastAt <= NOTICE_FRESH_MS;

/**
 * Decides whether an action of a sealed form may start now.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {string} action - The action, such as the run itself or the version probe before it.
 * @param {{head: string, records: FormRecord[]}} chain - All records of the task, and the head that the living component holds in its memory.
 * @param {object} moment - What else counts at this moment.
 * @param {number} moment.now - The time in milliseconds.
 * @param {import('./precondition.mjs').Verdict | null} moment.verdict - The independent verdict that the caller supplied.
 * @param {readonly string[] | null} moment.verdictKeys - The keys that may sign one, or null when the installation demands none.
 * @returns {{ok: true} | import('./refusal.mjs').Refusal} The release, or the refusal.
 */
export const mayRelease = (form, action, chain, { now, verdict, verdictKeys }) => {
  if (!isIntact(form)) return refuse('request_changed', 'The prepared request is not what was sealed.');
  if (!isWhole(chain)) return refuse('state_integrity_unproven', 'A record of this task is missing or damaged.');
  const ofAttempt = chain.records.filter(({ task, attempt }) => task === form.task.key && attempt === form.task.attempt);
  if (ofAttempt.some(({ kind }) => kind === 'cancel')) return refuse('cancelled', 'This attempt was cancelled.');
  if (ofAttempt.some((record) => record.kind === 'release' && record.action === action)) return refuse('already_released', `The action ${action} of this attempt has started before.`);
  const blocked = verdictProblem(form, verdict, verdictKeys, now);
  if (blocked) return blocked;
  const own = chain.records.filter((record) => record.form === form.digest);
  if (form.needsApproval.length > 0 && !own.some(({ kind, at }) => kind === 'approval' && at <= now && now - at < APPROVAL_MS)) {
    return refuse('approval_required', `A person must approve: ${form.needsApproval.join(', ')}.`);
  }
  const announced = own.some((record) => record.kind === 'notice' && record.action === action && announces(record, now));
  return announced ? { ok: true } : refuse('notice_missing', `No current notice announces the action ${action}.`);
};
