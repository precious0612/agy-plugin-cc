// SPDX-License-Identifier: Apache-2.0
/** @file Decides whether a task may get one more attempt, and whether that attempt may go on with an earlier conversation. */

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
 * Finds the reason why a request that is new to a task cannot become its next attempt.
 *
 * @param {{view: import('./task-records.mjs').TaskView, records: import('./task-records.mjs').TaskRecord[]}} look - What the records of the task say.
 * @param {import('./submission.mjs').SealedForm} form - The sealed request.
 * @returns {import('./refusal.mjs').Refusal | null} The refusal, or null when it may follow.
 */
export const attemptProblem = ({ view, records }, form) => {
  const { id, attempt } = form.task;
  if (view.forms.some(({ task }) => spellingConflict(task.id, id))) return refuse('invalid_request', 'The task id differs from an earlier one only in the size of its letters.');
  if (formOf(view, attempt)) return refuse('request_conflict', 'This attempt of the task was submitted with another request, or the installation has changed since.');
  const next = Math.max(0, ...view.forms.map(({ task }) => task.attempt)) + 1;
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
 * Lists the attempts that belong to one conversation.
 *
 * @param {import('./task-records.mjs').TaskView} view - What the records of the task say.
 * @param {number} attempt - One of its attempts.
 * @returns {number[]} All of them in their order; the first one began the conversation.
 */
export const conversationOf = (view, attempt) => {
  const root = rootOf(view, attempt);
  return view.forms.map(({ task }) => task.attempt).filter((one) => rootOf(view, one) === root).sort((one, other) => one - other);
};

/**
 * Decides whether the conversation of an earlier attempt may go on.
 *
 * WHY: what a conversation has seen cannot be taken back. So it goes on only while everything that it
 * was offered is still open to the agent, and never after a step that nobody had allowed.
 *
 * @param {{view: import('./task-records.mjs').TaskView, records: import('./task-records.mjs').TaskRecord[]}} look - What the records of the task say.
 * @param {{attempt: number, resume: number}} request - The new attempt and the earlier one.
 * @param {(attempt: number) => object | null} answerOf - Gives what an attempt left, or null when that cannot be read.
 * @param {(path: string) => boolean} isClosed - Tells for a file of the project whether the user's own rules close it now.
 * @returns {{ok: true, conversation: string, rights: import('./rights.mjs').Rights} | import('./refusal.mjs').Refusal} The conversation with the rights that it had, or the refusal.
 */
export const conversationFor = ({ view, records }, { attempt, resume }, answerOf, isClosed) => {
  const form = formOf(view, resume);
  if (!form) return refuse('resume_unavailable', 'This task has no such attempt.');
  const members = conversationOf(view, resume).filter((one) => one < attempt);
  const ends = members.map((one) => endOfAttempt(records, one));
  if (ends.includes(undefined)) return refuse('resume_unavailable', 'An attempt of this conversation is still at work, or nobody knows how it ended.');
  if (ends.some(({ code }) => code === 'foreign_step')) return refuse('resume_unavailable', 'The conversation took a step outside of its rights.');
  const answers = members.map(answerOf);
  const conversation = answers[members.indexOf(resume)]?.report.facts?.conversationId;
  const isReceived = records.some((record) => record.kind === 'received' && record.attempt === resume);
  if (answers.includes(null) || !isReceived || !isConversation(conversation)) return refuse('resume_unavailable', 'That attempt left no conversation that can go on.');
  const offered = answers.flatMap(({ given }) => given?.project?.files ?? []);
  if (offered.some(({ path }) => isClosed(path))) return refuse('resume_outdated', 'A rule of yours now closes a file that the conversation was offered.', 'Start a new conversation.');
  return { ok: true, conversation, rights: form.effective };
};
