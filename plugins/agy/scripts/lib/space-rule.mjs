// SPDX-License-Identifier: Apache-2.0
/** @file Decides from the reservations of all tasks whether one more fits, and when to hint that space gets scarce. A limit gives no right to delete anything. */

import { refuse } from './refusal.mjs';

const MIB = 1024 * 1024;

/** The share of a limit from which on an answer carries a hint. */
export const HINT_SHARE = 0.8;

/** The largest number that a reservation can name. Whatever is larger counts as this much, which is beyond every limit too. */
export const MOST = 999_999_999_999_999;

/**
 * The limits of an installation.
 *
 * @typedef {object} Limits
 * @property {Size} task - The material of one task.
 * @property {Size} installation - The material of all tasks together.
 * @property {{records: number, bytes: number}} journal - The records of one task, apart from its material.
 * @property {number} tasks - The number of tasks with records.
 * @property {number} requests - The number of remembered request ids.
 */

/** @typedef {{bytes: number, entries: number}} Size */

/** @type {Readonly<Limits>} The limits that hold unless a deployment sets others. */
export const LIMITS = Object.freeze({
  task: Object.freeze({ bytes: 256 * MIB, entries: 10_000 }),
  installation: Object.freeze({ bytes: 1024 * MIB, entries: 25_000 }),
  journal: Object.freeze({ records: 400, bytes: MIB }),
  tasks: 1000,
  requests: 10_000,
});

/**
 * The size of one object at one stage.
 *
 * An object gets one reservation for each stage that it reaches. None of them is ever renamed, and
 * the latest stage counts. So a look during a change sees the earlier or the later size, but never none.
 *
 * @typedef {object} Reservation
 * @property {string} task - The key of the task.
 * @property {string} object - The id of the object.
 * @property {number} bytes - The bytes.
 * @property {number} entries - The number of files, folders and links.
 * @property {'reserved' | 'measured' | 'sealed'} stage - The upper size before the object exists, the real size once its writers are gone, or the noted size of the finished object.
 */

const STAGES = Object.freeze(['reserved', 'measured', 'sealed']);
const NAME = /^([0-9a-f]{64})\.([0-9a-f]{16})\.(\d{1,15})\.(\d{1,15})\.(reserved|measured|sealed)$/;

/**
 * Tells how far a stage is.
 *
 * @param {Reservation} reservation - The reservation.
 * @returns {number} A larger number for a later stage.
 */
export const rankOf = ({ stage }) => STAGES.indexOf(stage);

/**
 * Writes a reservation as a file name, so it exists completely or not at all.
 *
 * @param {Reservation} reservation - The reservation.
 * @returns {string} The name, which `reservationOf` can always read.
 */
export const nameOf = ({ task, object, bytes, entries, stage }) => `${task}.${object}.${Math.min(bytes, MOST)}.${Math.min(entries, MOST)}.${stage}`;

/**
 * Reads a reservation from its file name.
 *
 * @param {string} name - The name.
 * @returns {Reservation | null} The reservation, or null for any other name.
 */
export const reservationOf = (name) => {
  const [, task, object, bytes, entries, stage] = NAME.exec(name) ?? [];
  return task === undefined ? null : { task, object, bytes: Number(bytes), entries: Number(entries), stage };
};

const latestOf = (same) => {
  const last = Math.max(...same.map((one) => rankOf(one)));
  const counting = same.filter((one) => rankOf(one) === last);
  return { ...counting[0], bytes: Math.max(...counting.map(({ bytes }) => bytes)), entries: Math.max(...counting.map(({ entries }) => entries)) };
};

/**
 * Finds the reservation that counts for each object.
 *
 * @param {readonly Reservation[]} reservations - All reservations.
 * @returns {Reservation[]} The one of the latest stage for each object; the larger sizes where two of a stage differ.
 */
export const counted = (reservations) => Array.from(Map.groupBy(reservations, ({ task, object }) => `${task}.${object}`).values(), (same) => latestOf(same));

const sumOf = (reservations) => reservations.reduce((sum, { bytes, entries }) => ({ bytes: sum.bytes + bytes, entries: sum.entries + entries }), { bytes: 0, entries: 0 });

/**
 * Adds up what is reserved.
 *
 * @param {readonly Reservation[]} reservations - All reservations.
 * @param {string | null} task - The key of the task that asks, or null for none.
 * @returns {{task: Size, installation: Size, finished: Size}} The sums; `finished` is the part of the installation that only waits for its release.
 */
export const usageOf = (reservations, task) => {
  const counting = counted(reservations);
  return {
    task: sumOf(counting.filter((one) => one.task === task)),
    installation: sumOf(counting),
    finished: sumOf(counting.filter(({ stage }) => stage === 'sealed')),
  };
};

const SCOPES = Object.freeze({ task: 'this task', installation: 'this installation' });

/**
 * Tells whether a size is beyond a limit.
 *
 * @param {Size} used - The size.
 * @param {Size} limit - The limit, which itself is still allowed.
 * @returns {boolean} True when the bytes or the entries are too many.
 */
export const isAbove = (used, limit) => used.bytes > limit.bytes || used.entries > limit.entries;

const isScarce = (used, limit) => used.bytes >= limit.bytes * HINT_SHARE || used.entries >= limit.entries * HINT_SHARE;

/**
 * Names the scopes in which most of the space is taken.
 *
 * @param {{task: Size, installation: Size}} usage - The sums.
 * @param {Limits} limits - The limits.
 * @returns {('task' | 'installation')[]} The scopes from 80 percent on.
 */
export const hintsOf = (usage, limits) => Object.keys(SCOPES).filter((scope) => isScarce(usage[scope], limits[scope]));

/**
 * Decides whether the reservations, the new one included, stay within the limits.
 *
 * @param {{task: Size, installation: Size}} usage - The sums with the new reservation.
 * @param {Limits} limits - The limits.
 * @returns {{ok: true, hints: string[]} | import('./refusal.mjs').Refusal} The hints, or the refusal.
 */
export const judge = (usage, limits) => {
  const full = Object.keys(SCOPES).find((scope) => isAbove(usage[scope], limits[scope]));
  return full === undefined ? { ok: true, hints: hintsOf(usage, limits) } : refuse('quota_exceeded', `The space of ${SCOPES[full]} does not hold this object.`);
};
