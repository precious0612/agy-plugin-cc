// SPDX-License-Identifier: Apache-2.0
/** @file Keeps the reservations as empty files whose names hold the sizes, so that programs at the same moment can never reserve more than the limits together. */

import { readdirSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onDisk, privateFolder } from './private-folder.mjs';
import { refuse } from './refusal.mjs';
import { LIMITS, counted, hintsOf, judge, nameOf, rankOf, reservationOf, usageOf } from './space-rule.mjs';

const folderOf = (state) => join(state.folder, 'space');

const namesIn = (state) => {
  try {
    return readdirSync(folderOf(state)).filter((name) => !name.startsWith('.'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

const parsed = (name) => {
  const reservation = reservationOf(name);
  if (reservation === null) throw Object.assign(new Error('Something else lies among the reservations.'), { code: 'ESTRANGE' });
  return reservation;
};

const freeBytes = (state) => {
  // The data folder above is there before the first task, too.
  const { bavail, bsize } = statfsSync(dirname(state.folder));
  return bavail * bsize;
};

const remove = (state, reservation) => {
  try {
    unlinkSync(join(folderOf(state), nameOf(reservation)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

/**
 * Notes a further stage of an object. Whatever was noted before stays, because the latest stage counts.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./space-rule.mjs').Reservation} reservation - The object with the size of the stage.
 * @returns {void}
 * @throws {Error} When the disk refuses it.
 */
export const note = (state, reservation) => writeFileSync(join(privateFolder(folderOf(state)), nameOf(reservation)), '', { mode: 0o600 });

/**
 * Reads all reservations of all stages.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @returns {import('./space-rule.mjs').Reservation[]} The reservations.
 * @throws {Error} When the folder cannot be read or holds something else.
 */
export const reservationsIn = (state) => namesIn(state).map((name) => parsed(name));

const judged = (state, reservations, { task, bytes }, { limits = LIMITS, freeOf = freeBytes }) => {
  const verdict = judge(usageOf(reservations, task), limits);
  return verdict.ok && freeOf(state) < bytes ? refuse('quota_exceeded', 'The disk has less free space than this may need.', 'Make room on the disk; the component deletes nothing for it.') : verdict;
};

/**
 * Finds out whether new objects of a task would get their space now. It reserves nothing, so another program can still be faster.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} task - The key of the task.
 * @param {readonly import('./space-rule.mjs').Size[]} plans - The upper sizes of the objects.
 * @param {{limits?: import('./space-rule.mjs').Limits, freeOf?: (state: object) => number}} [circumstances] - The limits, and how to ask for the free bytes of the disk.
 * @returns {{ok: true, hints: string[]} | import('./refusal.mjs').Refusal} The hints, or the refusal that a reservation would get.
 */
export const wouldFit = (state, task, plans, circumstances = {}) => onDisk(() => {
  const wanted = plans.map(({ bytes, entries }, index) => ({ task, object: `wanted-${index}`, bytes, entries, stage: 'reserved' }));
  return judged(state, [...reservationsIn(state), ...wanted], { task, bytes: wanted.reduce((sum, { bytes }) => sum + bytes, 0) }, circumstances);
});

/**
 * Reserves the space of a registered object before anything is created.
 *
 * The reservation exists before all are added up. So of two programs at the same moment both can be
 * refused, but never do both get the last space.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {{task: string, object: string, bytes: number, entries: number}} plan - The object with its upper size.
 * @param {{limits?: import('./space-rule.mjs').Limits, freeOf?: (state: object) => number}} [circumstances] - The limits, and how to ask for the free bytes of the disk.
 * @returns {{ok: true, hints: string[]} | import('./refusal.mjs').Refusal} The hints, or the refusal, after which nothing is reserved.
 * @throws {Error} When the disk refuses a step; the reservation is taken back then.
 */
export const reserve = (state, plan, circumstances = {}) => {
  const reservation = { ...plan, stage: 'reserved' };
  note(state, reservation);
  try {
    const answer = judged(state, reservationsIn(state), plan, circumstances);
    if (!answer.ok) remove(state, reservation);
    return answer;
  } catch (error) {
    remove(state, reservation);
    throw error;
  }
};

const isOf = ({ task, object }) => (one) => one.task === task && one.object === object;

/**
 * Gives the space of an object back.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {{task: string, object: string}} object - The object.
 * @returns {void}
 * @throws {Error} When the disk refuses it.
 */
export const giveBack = (state, object) => {
  for (const one of reservationsIn(state).filter(isOf(object))) remove(state, one);
};

const isEqual = (one, other) => one !== undefined && nameOf(one) === nameOf(other);

/**
 * Makes exactly the given sizes count for the objects of one task.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {readonly import('./space-rule.mjs').Reservation[]} present - The reservations of the task as they were seen.
 * @param {readonly import('./space-rule.mjs').Reservation[]} due - One reservation for each object that takes space.
 * @returns {number} The number of objects whose size was wrong.
 * @throws {Error} When the disk refuses it.
 */
export const correct = (state, present, due) => {
  const counting = counted(present);
  const wrong = due.filter((one) => !isEqual(counting.find(isOf(one)), one));
  const needless = counting.filter((one) => !due.some(isOf(one)));
  // WHY: the right size is noted before a wrong one goes, so the object is counted at every moment.
  for (const one of wrong) note(state, one);
  const outranking = wrong.flatMap((right) => present.filter(isOf(right)).filter((noted) => rankOf(noted) >= rankOf(right) && !isEqual(noted, right)));
  for (const one of [...outranking, ...needless.flatMap((gone) => present.filter(isOf(gone)))]) remove(state, one);
  return wrong.length + needless.length;
};

/**
 * Reports what is reserved, and apart from it what the disk still has.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string | null} task - The key of a task, or null for none.
 * @param {{limits?: import('./space-rule.mjs').Limits, freeOf?: (state: object) => number}} [circumstances] - The limits, and how to ask for the free bytes of the disk.
 * @returns {{ok: true, task: import('./space-rule.mjs').Size, installation: import('./space-rule.mjs').Size, finished: import('./space-rule.mjs').Size, free: number, hints: string[]} | import('./refusal.mjs').Refusal} The report; `finished` is the part that only waits for its release.
 */
export const spaceOf = (state, task, { limits = LIMITS, freeOf = freeBytes } = {}) => onDisk(() => {
  const usage = usageOf(reservationsIn(state), task);
  return { ok: true, ...usage, free: freeOf(state), hints: hintsOf(usage, limits) };
});
