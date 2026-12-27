// SPDX-License-Identifier: Apache-2.0
/** @file Decides from the records of a sealed form whether one action may start now. A notice, a receipt and an approval never stand in for each other. */

import { verdictProblem } from './precondition.mjs';
import { headOf } from './record-chain.mjs';
import { refuse } from './refusal.mjs';
import { isIntact } from './submission.mjs';
import { isTaskRecord } from './task-records.mjs';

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

const isWhole = ({ head, records }) => Array.isArray(records) && Array.from(records).every((record) => isTaskRecord(record)) && headOf(records) === head;

const announces = ({ firstAt, lastAt, messages }, now) =>
  messages >= NOTICE_MESSAGES && lastAt - firstAt >= NOTICE_SPREAD_MS && lastAt <= now && now - firstAt >= NOTICE_MS && now - lastAt <= NOTICE_FRESH_MS;

/**
 * Decides whether an action of a sealed form may start now.
 *
 * Every record can hold an action back, but only a trusted one can open it: a record that another
 * program added in the right form cannot be told from one of the component.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {string} action - The action, such as the run itself or the version probe before it.
 * @param {{head: string, records: import('./task-records.mjs').TaskRecord[], trusted: ReadonlySet<number>}} chain - All records of the task, the head that the living component holds in its memory, and the places of the records that it wrote itself.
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
  const trusted = chain.records.filter((record, index) => record.form === form.digest && chain.trusted.has(index));
  if (form.needsApproval.length > 0 && !trusted.some(({ kind, at }) => kind === 'approval' && at <= now && now - at < APPROVAL_MS)) {
    return refuse('approval_required', `A person must approve: ${form.needsApproval.join(', ')}.`);
  }
  const announced = trusted.some((record) => record.kind === 'notice' && record.action === action && announces(record, now));
  return announced ? { ok: true } : refuse('notice_missing', `No current notice announces the action ${action}.`);
};
