// SPDX-License-Identifier: Apache-2.0
/** @file Decides what the records of a task may still be used for, by who wrote them and who could have changed them since. */

import { refuse } from './refusal.mjs';
import { RUN } from './task-records.mjs';

/**
 * On what the trust in the records of a task rests.
 *
 * - `held`: this running component wrote them and compared them with what it holds in its memory.
 * - `protected`: since before the first of them, nobody but the component could write there.
 * - `unprotected`: neither; another program of the same user could have written them.
 * - `changed`: this running component holds something else in its memory.
 *
 * @typedef {'held' | 'protected' | 'unprotected' | 'changed'} Basis
 */

const WRITE_BY_OTHERS = 0o022;

const belongs = ({ uid, mode }, user) => uid === user && (mode & WRITE_BY_OTHERS) === 0;

// WHY: the owner of a file can set the time of its content but not that of its last change, and a record can state any time, so all three count.
// The times of a file have fractions of a millisecond and the clock has none, so a file of this very millisecond would otherwise lie in the future.
const isWithin = ({ stated, modified, changed }, since, now) => [stated, modified, changed].map((time) => Math.floor(time)).every((time) => time >= since && time <= now);

const areProtected = ({ look, protectedSince, user, now }) => {
  // WHY: a task without records proves nothing, so an empty journal must not pass every check below.
  if (protectedSince === null || look.records.length === 0) return false;
  const written = look.files.map((file, index) => ({ ...file, stated: look.records[index].at }));
  return look.folders.every((folder) => belongs(folder, user)) && written.every((file) => belongs(file, user) && isWithin(file, protectedSince, now));
};

/**
 * Finds out on what the trust in the records rests.
 *
 * @param {object} facts - The facts.
 * @param {{records: object[], files: {uid: number, mode: number, modified: number, changed: number}[], folders: {uid: number, mode: number}[]}} facts.look - The records with what the system says about their files and folders.
 * @param {boolean | null} facts.held - Whether the records match what this running component holds in its memory; null when it holds nothing about them.
 * @param {number | null} facts.protectedSince - The start of the protection that the installation proved, or null.
 * @param {number} facts.user - The user id of the component.
 * @param {number} facts.now - The time in milliseconds.
 * @returns {Basis} The basis.
 */
export const basisOf = ({ look, held, protectedSince, user, now }) => {
  if (held !== null) return held ? 'held' : 'changed';
  return areProtected({ look, protectedSince, user, now }) ? 'protected' : 'unprotected';
};

/**
 * Tells whether this running component started an attempt itself. Then it wrote the records on what the attempt was allowed to do, and finds every later change of them.
 *
 * @param {{records: import('./task-records.mjs').TaskRecord[], trusted: ReadonlySet<number>}} look - The records of the task, and the places of those that this program wrote.
 * @param {number} attempt - The attempt.
 * @returns {boolean} False for an attempt that another program started, such as an earlier server.
 */
export const wasStartedHere = ({ records, trusted }, attempt) => records.some((record, index) => record.kind === 'release' && record.action === RUN && record.attempt === attempt && trusted.has(index));

const PROVEN = Object.freeze(['held', 'protected']);
const ANY = Object.freeze(['held', 'protected', 'unprotected', 'changed']);

/** For each use of the records, the bases that allow it. New work needs no old record. */
export const USES = Object.freeze({
  new_task: ANY,
  read_result: ANY,
  resume_read: ANY,
  resume_write: PROVEN,
  import: PROVEN,
  release: PROVEN,
});

const REMEDY = Object.freeze({
  resume_write: 'Start a new task that writes.',
  import: 'Take the change as data and check it yourself, or start a new task that writes.',
  release: 'Supply independent evidence of the objects, or keep the material.',
});

/**
 * Decides whether the records of a task may be used for something.
 *
 * @param {keyof typeof USES} use - What for.
 * @param {Basis} basis - On what the trust rests.
 * @returns {{ok: true, verified: boolean} | import('./refusal.mjs').Refusal} The permission, with whether the records count as verified, or the refusal.
 */
export const mayUse = (use, basis) =>
  USES[use].includes(basis) ? { ok: true, verified: PROVEN.includes(basis) } : refuse('state_integrity_unproven', 'Nothing proves that the records of this task are unchanged.', REMEDY[use]);
