// SPDX-License-Identifier: Apache-2.0
/** @file Decides whether a task may get one more attempt, and whether that attempt may go on with an earlier conversation. */

import { hasAgentEnded } from './diagnosis.mjs';
import { refuse } from './refusal.mjs';
import { isConversation, versionOf } from './submission.mjs';
import { spellingConflict } from './task-identity.mjs';
import { isAtWork } from './task-records.mjs';

const formOf = ({ forms }, attempt) => forms.find(({ task }) => task.attempt === attempt);

/**
 * Finds the record with which an attempt ended.
 *
 * @param {import('./task-records.mjs').TaskRecord[]} records - The records of the task.
 * @param {number} attempt - The attempt.
 * @returns {{outcome: string, code: string, at: number} | undefined} The record; none for an attempt without a known end.
 */
export const endOfAttempt = (records, attempt) => records.find((record) => record.kind === 'ended' && record.attempt === attempt);

const isSameWork = (one, other) => {
  const [first, second] = [one, other].map(versionOf);
  return first.version === second.version && first.scope === second.scope;
};

/**
 * Finds the reason why a request that was not started yet cannot become the next attempt of a task, or go on being it.
 *
 * @param {{view: import('./task-records.mjs').TaskView, records: import('./task-records.mjs').TaskRecord[]}} look - What the records of the task say.
 * @param {import('./submission.mjs').SealedForm} form - The sealed request.
 * @returns {import('./refusal.mjs').Refusal | null} The refusal, or null when it may follow.
 */
export const attemptProblem = ({ view, records }, form) => {
  const { id, attempt } = form.task;
  if (view.forms.some(({ task }) => spellingConflict(task.id, id))) return refuse('invalid_request', 'The task id differs from an earlier one only in the size of its letters.');
  const known = formOf(view, attempt);
  if (known && known.digest !== form.digest) return refuse('request_conflict', 'This attempt of the task was submitted with another request, or the installation has changed since.');
  const last = Math.max(0, ...view.forms.map(({ task }) => task.attempt));
  // WHY: what a later attempt did in the same conversation was not looked at when this one was submitted.
  if (known) return attempt === last ? null : refuse('record_conflict', `Attempt ${last} of this task exists already, so this one does not start any more.`, 'Submit the work as the next attempt.');
  const next = last + 1;
  if (attempt !== next) return refuse('record_conflict', `The next attempt of this task has the number ${next}.`, 'Submit it with this number.');
  if (isAtWork(view)) return refuse('task_busy', 'An earlier attempt of this task is still at work, or nobody knows how it ended.');
  const answered = view.forms.find((one) => isSameWork(one, form) && endOfAttempt(records, one.task.attempt)?.outcome === 'completed');
  return answered ? refuse('already_answered', `Attempt ${answered.task.attempt} of this task already gave a result for exactly this request.`) : null;
};

const rootOf = (view, attempt) => {
  const { resume } = formOf(view, attempt) ?? { resume: null };
  return resume === null ? attempt : rootOf(view, resume.attempt);
};

/**
 * Finds out which attempts make up the conversation of an attempt.
 *
 * An attempt that was given up or refused before agy started for it is no part of the conversation,
 * because nothing of it can have come in.
 *
 * @param {{view: import('./task-records.mjs').TaskView, records: import('./task-records.mjs').TaskRecord[]}} look - What the records of the task say.
 * @param {number} attempt - The attempt.
 * @returns {{first: number, ran: number[]}} The attempt that began the conversation, and all attempts for which agy was started, in their order.
 */
export const conversationOf = ({ view, records }, attempt) => {
  const first = rootOf(view, attempt);
  const ran = records.filter((record) => record.kind === 'spawned' && rootOf(view, record.attempt) === first).map((record) => record.attempt);
  return { first, ran };
};

/**
 * Decides whether the conversation of an earlier attempt may go on.
 *
 * WHY: what a conversation has seen cannot be taken back. So it goes on only while everything that it
 * was offered is still open to the agent, and never after a step that nobody had allowed or a write
 * outside of its right. A program of an earlier attempt that may still run could write in the
 * conversation at the same time, so its end must be proven as well.
 *
 * @param {{view: import('./task-records.mjs').TaskView, records: import('./task-records.mjs').TaskRecord[]}} look - What the records of the task say.
 * @param {{attempt: number, resume: number}} request - The new attempt and the earlier one.
 * @param {(attempt: number) => Pick<ReturnType<typeof import('./task-answer.mjs').leftBy>, 'content' | 'check'>} leftOf - Gives what an attempt left.
 * @param {(path: string) => boolean} isClosed - Tells for a file of the project of the conversation whether the user's own rules close it now.
 * @returns {{ok: true, conversation: string} | import('./refusal.mjs').Refusal} The id that agy gave to the conversation, or the refusal.
 */
export const conversationFor = (look, { attempt, resume }, leftOf, isClosed) => {
  const { records } = look;
  const members = conversationOf(look, resume).ran.filter((one) => one < attempt);
  const ends = members.map((one) => endOfAttempt(records, one));
  if (ends.includes(undefined)) return refuse('resume_unavailable', 'An attempt of this conversation is still at work, or nobody knows how it ended.');
  if (ends.some(({ code }) => code === 'foreign_step')) return refuse('resume_unavailable', 'The conversation took a step outside of its rights.');
  const lefts = members.map(leftOf);
  const answers = lefts.map(({ content }) => content);
  const conversation = answers[members.indexOf(resume)]?.report.facts?.conversationId;
  const isReceived = records.some((record) => record.kind === 'received' && record.attempt === resume);
  if (answers.includes(null) || !isReceived || !isConversation(conversation)) return refuse('resume_unavailable', 'That attempt left no conversation that can go on.');
  if (lefts.some(({ content, check }) => content.given?.project && check?.written?.count !== 0)) return refuse('resume_unavailable', 'A run of this conversation wrote outside of its right, or nobody can tell whether it did.');
  if (!answers.every(({ report }) => hasAgentEnded(report))) return refuse('resume_unavailable', 'Nobody can prove that every program of the earlier run has ended, and one of them could still write in this conversation.');
  // A patch also shows the earlier content of a file, and of one that is gone. A change without a patch was only named.
  const offered = answers.flatMap(({ given }) => [...(given?.project?.files ?? []), ...(given?.changes?.list ?? []).filter(({ withoutPatch }) => withoutPatch === null)]);
  if (offered.some(({ path }) => isClosed(path))) return refuse('resume_outdated', 'A rule of yours now closes a file that the conversation was offered.', 'Start a new conversation.');
  return { ok: true, conversation };
};
