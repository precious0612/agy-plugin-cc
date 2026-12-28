// SPDX-License-Identifier: Apache-2.0
/** @file Decides from the records of a sealed form whether one action may start now. A notice, a receipt and an approval never stand in for each other. */

import { verdictProblem } from './precondition.mjs';
import { headOf } from './record-chain.mjs';
import { refuse } from './refusal.mjs';
import { isIntact } from './submission.mjs';
import { isTaskRecord } from './task-records.mjs';

const isWhole = ({ head, records }) => Array.isArray(records) && Array.from(records).every((record) => isTaskRecord(record)) && headOf(records) === head;

/**
 * What the installation and the component supply for a decision. Of all this only the verdict comes from a caller, and it counts by its signature alone.
 *
 * @typedef {object} Moment
 * @property {number} now - The time in milliseconds.
 * @property {Readonly<Record<string, import('./notice-channels.mjs').NoticeChannel>>} channels - The channels through which a notice counts on this host, by their names.
 * @property {number} approvalMs - How long an approval holds.
 * @property {import('./precondition.mjs').Verdict | null} verdict - The independent verdict that the caller supplied.
 * @property {readonly string[] | null} verdictKeys - The keys that may sign one, or null when the installation demands none.
 */

// WHY: only a plain `true` of a sound channel may open anything. A channel that fails, or that answers with a promise, counts as a no.
const confirms = (channel, question, record, moment) => {
  try {
    const answer = channel[question](record, moment);
    // WHY: nobody waits for a promise here, and when it fails later without a listener, Node.js ends the whole component.
    if (answer instanceof Promise) answer.catch(() => {});
    return record.at <= moment && answer === true;
  } catch {
    return false;
  }
};

// Finds the records that announce exactly this action through an accepted channel.
const announcementsOf = (records, action, channels) => records.flatMap(({ index, record }) => {
  if (record.kind !== 'notice' || record.action !== action || !Object.hasOwn(channels, record.channel)) return [];
  const channel = channels[record.channel];
  return [{ index, wasGivenAt: (moment) => confirms(channel, 'wasGiven', record, moment), isCurrentAt: (moment) => confirms(channel, 'isCurrent', record, moment) }];
});

/**
 * Finds out whether a person approved this action after a notice had told them of it.
 *
 * WHY: an approval that comes before the notice was given blindly. The place in the journal and the
 * time must both say that the notice came first. How long the person thought about it does not matter.
 * An approval opens the action that it names and no other one of the same task.
 */
const approvalProblem = (records, action, announcements, needed, { now, approvalMs }) => {
  const holding = records.filter(({ record }) => record.kind === 'approval' && record.action === action && record.at <= now && now - record.at < approvalMs);
  if (holding.length === 0) return refuse('approval_required', `A person must approve: ${needed.join(', ')}.`);
  const isInformed = ({ index, record }) => announcements.some((notice) => notice.index < index && notice.wasGivenAt(record.at));
  return holding.some(isInformed) ? null : refuse('approval_required', 'No complete notice of this action came before the approval.', 'Announce exactly this action, then approve it.');
};

/**
 * Decides whether an action of a sealed form may start now.
 *
 * The order is notice, approval, start. An action that needs no approval starts after its notice.
 * Every record can hold an action back, but only a trusted one can open it: a record that another
 * program added in the right form cannot be told from one of the component. Whether a notice still
 * counts is a matter of its channel; this rule knows no time and no number for it.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {string} action - The action, such as the run itself or the version probe before it.
 * @param {{head: string, records: import('./task-records.mjs').TaskRecord[], trusted: ReadonlySet<number>}} chain - All records of the task, the head that the living component holds in its memory, and the places of the records that it wrote itself.
 * @param {Moment} moment - What else counts at this moment.
 * @returns {{ok: true} | import('./refusal.mjs').Refusal} The release, or the refusal.
 */
export const mayRelease = (form, action, chain, { now, channels, approvalMs, verdict, verdictKeys }) => {
  if (!isIntact(form)) return refuse('request_changed', 'The prepared request is not what was sealed.');
  if (!isWhole(chain)) return refuse('state_integrity_unproven', 'A record of this task is missing or damaged.');
  const ofAttempt = chain.records.filter(({ task, attempt }) => task === form.task.key && attempt === form.task.attempt);
  if (ofAttempt.some(({ kind }) => kind === 'cancel')) return refuse('cancelled', 'This attempt was cancelled.');
  if (ofAttempt.some((record) => record.kind === 'release' && record.action === action)) return refuse('already_released', `The action ${action} of this attempt has started before.`);
  const blocked = verdictProblem(form, verdict, verdictKeys, now);
  if (blocked) return blocked;
  // WHY: where no notice can be shown, an approval would not help either, so nobody is asked for one.
  if (Object.keys(channels ?? {}).length === 0) return refuse('notice_missing', 'No verified channel can show a notice on this host.', 'Start it from a host on which such a channel was observed to work.');
  const trusted = Array.from(chain.records.entries(), ([index, record]) => ({ index, record })).filter(({ index, record }) => record.form === form.digest && chain.trusted.has(index));
  const announcements = announcementsOf(trusted, action, channels);
  const unapproved = form.needsApproval.length > 0 ? approvalProblem(trusted, action, announcements, form.needsApproval, { now, approvalMs }) : null;
  if (unapproved) return unapproved;
  return announcements.some(({ isCurrentAt }) => isCurrentAt(now)) ? { ok: true } : refuse('notice_missing', `No current notice announces the action ${action}.`);
};
