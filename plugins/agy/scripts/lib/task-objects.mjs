// SPDX-License-Identifier: Apache-2.0
/** @file Creates and seals the files and folders of a task: each is registered before it exists, reserved before it can grow, and noted with its real size and digest at the end. */

import { randomBytes } from 'node:crypto';
import { lstatSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { openJournal, taskKeysIn } from './journal.mjs';
import { fingerprintOf, sizeOf } from './measure.mjs';
import { createNewFile, createNewFolder, ofDisk, onDisk, privateFolder } from './private-folder.mjs';
import { refuse } from './refusal.mjs';
import { correct, giveBack, note, reservationsIn, reserve } from './space.mjs';
import { LIMITS, counted, isAbove } from './space-rule.mjs';
import { flushFolder } from './state.mjs';
import { objectPlace } from './task-places.mjs';

// WHY: an answer and a recovery copy cannot be made again, so they must not be lost with the power once they are sealed. For the other classes the digest shows a loss.
// PERF: each file of these classes is flushed on its own, which takes some milliseconds; whoever writes them packs many small files into one.
const LASTING = Object.freeze(['exchange', 'recovery']);

// Names the folders from the one of a place up to the data folder, which is there before the first task.
const waysUp = (state, place) => {
  const above = dirname(place);
  return above === dirname(state.folder) ? [] : [above, ...waysUp(state, above)];
};

/**
 * Creates the empty file or folder of an object.
 *
 * @returns {{refusal: import('./refusal.mjs').Refusal | null, isLeft: boolean}} The refusal, if any, and whether something of the object lies in the place now.
 */
const createPlace = (state, place, shape) => {
  try {
    for (const folder of waysUp(state, place).reverse()) privateFolder(folder);
  } catch (error) {
    return { refusal: ofDisk(error), isLeft: false };
  }
  try {
    const create = shape === 'tree' ? createNewFolder : createNewFile;
    create(place);
    return { refusal: null, isLeft: true };
  } catch (error) {
    if (error.code === 'EEXIST') return { refusal: refuse('record_conflict', 'Something that is not registered lies in the place of the object.'), isLeft: false };
    return { refusal: ofDisk(error), isLeft: error.isLeft === true };
  }
};

// Withdraws an object that does not exist, if it was registered at all, and gives its space back.
const withdraw = (state, journal, object, now) => {
  const isRegistered = (entry) => entry.object === object && entry.state === 'registered';
  const withdrawn = journal.append(({ view }) => (view.objects.some(isRegistered) ? { record: { kind: 'object_withdrawn', at: now(), object } } : { ok: true }));
  if (withdrawn.ok || withdrawn.recorded) giveBack(state, { task: journal.key, object });
};

/**
 * Creates a file or folder of a task.
 *
 * It is registered in the journal first, then its upper size is reserved, then it is created. After a
 * crash between two of these steps the journal therefore names everything that can exist. Such an
 * object stays registered; its place is empty and is not used again.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./journal.mjs').Journal} journal - The journal of the task.
 * @param {{class: string, path: string, shape: 'file' | 'tree', bytes: number, entries: number, needs?: string[]}} plan - Its kind, its path in the folder of that kind, its upper size, and the objects of the task that it cannot do without.
 * @param {object} call - The circumstances of the call.
 * @param {import('./space-rule.mjs').Limits} [call.limits] - The limits of the installation.
 * @param {() => number} call.now - The clock, in milliseconds.
 * @param {(state: object) => number} [call.freeOf] - How to ask for the free bytes of the disk.
 * @returns {{ok: true, object: string, path: string, hints: string[]} | import('./refusal.mjs').Refusal} The id, the empty file or folder and the hints about scarce space, or the refusal. After a refusal the object is withdrawn and nothing of it is left, unless the disk refuses that too; then it stays registered and reserved.
 */
export const addObject = (state, journal, plan, { limits = LIMITS, now, freeOf }) => onDisk(() => {
  const object = randomBytes(8).toString('hex');
  const task = journal.key;
  const { class: kind, path, shape, bytes, entries, needs = [] } = plan;
  const place = objectPlace(state, task, plan);
  const remove = shape === 'tree' ? rmdirSync : unlinkSync;
  const undone = ({ code, reason, remedy }, isLeft) => {
    onDisk(() => {
      // WHY: an object is only withdrawn when nothing lies in its place; otherwise it stays registered and reserved.
      if (isLeft) remove(place);
      withdraw(state, journal, object, now);
    });
    return refuse(code, reason, remedy);
  };
  const registered = journal.append(() => ({ record: { kind: 'object_registered', at: now(), object, class: kind, path, shape, bytes, entries, needs } }));
  if (!registered.ok) return undone(registered, false);
  const reserved = onDisk(() => reserve(state, { task, object, bytes, entries }, { limits, freeOf }));
  if (!reserved.ok) return undone(reserved, false);
  const { refusal, isLeft } = createPlace(state, place, shape);
  if (refusal) return undone(refusal, isLeft);
  const noted = onDisk(() => {
    const { identity } = sizeOf(place);
    return journal.append(() => ({ record: { kind: 'object_created', at: now(), object, ...identity } }));
  });
  return noted.ok || noted.recorded ? { ok: true, object, path: place, hints: reserved.hints } : undone(noted, true);
});

const isThere = (place) => {
  try {
    lstatSync(place);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
};

/**
 * Finds out what an object without writers takes.
 *
 * @returns {{bytes: number, entries: number, problem: string | null} | null} The size, or null when nothing lies there.
 */
const realSize = (place, entry, limits) => {
  if (!isThere(place)) return null;
  try {
    const { taken, entries } = sizeOf(place);
    return { bytes: taken, entries, problem: null };
  } catch (error) {
    // WHY: what cannot be measured can hold any amount, so it counts as much as a whole task may take.
    return { bytes: Math.max(entry.bytes, limits.task.bytes), entries: Math.max(entry.entries, limits.task.entries), problem: `The object cannot be measured (${error.code}).` };
  }
};

/**
 * Notes what an object without writers really takes, so that the rest of its reservation is free again.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./journal.mjs').Journal} journal - The journal of the task.
 * @param {string} object - The id of an object that was created and not sealed.
 * @param {{limits?: import('./space-rule.mjs').Limits}} [call] - The limits of the installation.
 * @returns {{ok: true, entry: import('./task-records.mjs').TaskObject, place: string} | import('./refusal.mjs').Refusal} The object with its place, or the refusal when it cannot be measured or takes more than a whole task may.
 */
export const measureObject = (state, journal, object, { limits = LIMITS } = {}) => onDisk(() => {
  const seen = journal.look();
  if (!seen.ok) return seen;
  const entry = seen.view.objects.find((one) => one.object === object);
  if (entry?.state !== 'created') return refuse('record_conflict', 'This object is not open.');
  const place = objectPlace(state, journal.key, entry);
  const size = realSize(place, entry, limits);
  if (size === null) return refuse('object_unproven', 'The object is gone.');
  // WHY: the real size counts from now on, also when a seal fails or a crash follows.
  note(state, { task: journal.key, object, bytes: size.bytes, entries: size.entries, stage: 'measured' });
  if (size.problem) return refuse('object_unproven', size.problem);
  return isAbove(size, limits.task) ? refuse('object_unproven', 'The object is larger than a whole task may be.') : { ok: true, entry, place };
});

const TYPES = Object.freeze({ file: 'file', tree: 'folder' });

const isSame = (found, { shape, identity }) => found.type === TYPES[shape] && found.identity.dev === identity.dev && found.identity.ino === identity.ino;

// Reads the whole object; for lasting material it also makes everything durable that leads to it.
const fingerprinted = (state, place, entry, limits) => {
  try {
    const flush = LASTING.includes(entry.class);
    const found = fingerprintOf(place, { most: limits.task.entries, flush });
    if (flush) for (const folder of [...waysUp(state, place), dirname(state.folder)]) flushFolder(folder);
    return found;
  } catch (error) {
    return { problem: `The object cannot be read (${error.code}).` };
  }
};

const answerFor = ({ bytes, entries, sealed }) => ({ ok: true, bytes: sealed.bytes, entries: sealed.entries, digest: sealed.digest, exceeded: isAbove({ bytes: sealed.taken, entries: sealed.entries }, { bytes, entries }) });

/**
 * Notes the real size and the digest of a finished object. Its writers must have ended.
 *
 * An object that was sealed before is answered like the first time.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./journal.mjs').Journal} journal - The journal of the task.
 * @param {string} object - The id.
 * @param {{limits?: import('./space-rule.mjs').Limits, now: () => number}} call - The limits of the installation, and the clock in milliseconds.
 * @returns {{ok: true, bytes: number, entries: number, digest: string, exceeded: boolean} | import('./refusal.mjs').Refusal} The noted facts and whether the object had grown beyond its reservation, or the refusal. An object that is larger than a whole task may be is never read, and stays open.
 */
export const sealObject = (state, journal, object, { limits = LIMITS, now }) => onDisk(() => {
  const seen = journal.look();
  if (!seen.ok) return seen;
  const before = seen.view.objects.find((one) => one.object === object);
  if (before?.state === 'sealed') {
    const confirmed = journal.confirm();
    return confirmed.ok ? answerFor(before) : confirmed;
  }
  const measured = measureObject(state, journal, object, { limits });
  if (!measured.ok) return measured;
  const { entry, place } = measured;
  const found = fingerprinted(state, place, entry, limits);
  if (found.problem) return refuse('object_unproven', found.problem);
  if (!isSame(found, entry)) return refuse('object_unproven', 'Something else lies in the place of the object.');
  const sealed = { bytes: found.bytes, entries: found.entries, taken: found.taken, digest: found.digest };
  const noted = journal.append(() => ({ record: { kind: 'object_sealed', at: now(), object, ...sealed } }));
  if (!noted.ok) return noted;
  // WHY: the seal holds even if this note fails; the measured size counts until a rebuild notes it again.
  onDisk(() => note(state, { task: journal.key, object, bytes: found.taken, entries: found.entries, stage: 'sealed' }));
  return answerFor({ ...entry, sealed });
});

/**
 * Writes the content of a file that was just created, and seals it.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./journal.mjs').Journal} journal - The journal of the task.
 * @param {{object: string, path: string}} file - The file, as `addObject` gave it.
 * @param {unknown} content - The content: a text, or a value that is kept as JSON.
* @param {Parameters<typeof sealObject>[3]} call - The circumstances of the call.
 * @returns {ReturnType<typeof sealObject>} The noted facts, or the refusal.
 */
export const sealContent = (state, journal, { object, path }, content, call) => {
  const written = onDisk(() => {
    writeFileSync(path, typeof content === 'string' ? content : `${JSON.stringify(content)}\n`);
    return { ok: true };
  });
  return written.ok ? sealObject(state, journal, object, call) : written;
};

/**
 * Finds out which reservation an object needs.
 *
 * @returns {{reservation: import('./space-rule.mjs').Reservation, problem: string | null}[]} One entry, or none when the object takes no space.
 */
const dueFor = (state, key, present, { stopped, limits }) => (entry) => {
  const as = (size, stage, problem = null) => [{ reservation: { task: key, object: entry.object, bytes: size.bytes, entries: size.entries, stage }, problem }];
  if (entry.state === 'withdrawn') return [];
  if (entry.state === 'sealed') return as({ bytes: entry.sealed.taken, entries: entry.sealed.entries }, 'sealed');
  if (stopped) {
    const size = realSize(objectPlace(state, key, entry), entry, limits);
    return size === null ? [] : as(size, 'measured', size.problem);
  }
  const noted = counted(present).find(({ object, stage }) => object === entry.object && stage === 'measured');
  // WHY: an object that was found larger than its reservation does not shrink because another part of its task still runs.
  return noted && isAbove(noted, entry) ? as(noted, 'measured') : as(entry, 'reserved');
};

const settleTask = (state, journal, first, { isStopped, limits }) => {
  let [present, corrected] = [first, 0];
  for (;;) {
    const before = journal.look();
    if (!before.ok) return { corrected, isProven: false, unmeasured: [] };
    // WHY: a run that starts later than this question records its start first, so the journal moves and the question is asked again.
    const stopped = isStopped(journal.key);
    const due = before.view.objects.flatMap(dueFor(state, journal.key, present, { stopped, limits }));
    corrected += correct(state, present, due.map(({ reservation }) => reservation));
    const after = journal.look();
    // WHY: what a running program recorded meanwhile can make a reservation wrong that was just noted, so the journal must stand still around the correction.
    if (after.ok && after.head === before.head) return { corrected, isProven: true, unmeasured: due.flatMap(({ reservation, problem }) => (problem ? [reservation.object] : [])) };
    present = reservationsIn(state).filter(({ task }) => task === journal.key);
  }
};

/**
 * Brings all reservations back in line with the journals and with what really lies on the disk, for example after a crash.
 *
 * A sealed object counts with its noted size. An open one counts with its real size once its writers
 * are known to be gone, and with its upper size until then. An object that cannot be measured counts
 * as much as a whole task may take, and is named. The reservations of a task whose records cannot be
 * trusted stay as they are. Nothing but reservations is changed.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {object} facts - What the caller knows.
 * @param {(task: string) => boolean} facts.isStopped - Tells for the key of a task whether all its writers are known to be gone now. A program of the component that adds or seals an object of the task is a writer too. It is asked again whenever the records have moved.
 * @param {import('./space-rule.mjs').Limits} [facts.limits] - The limits of the installation.
 * @param {(task: string) => import('./journal.mjs').Journal} [facts.journalOf] - Gives the journal that this program keeps open for a task, so that its memory counts too; opens a new one by default.
 * @returns {{ok: true, corrected: number, unmeasured: {task: string, object: string}[], unproven: string[]} | import('./refusal.mjs').Refusal} The number of corrections, the objects that could not be measured, and the tasks whose reservations were left alone.
 */
export const rebuildSpace = (state, { isStopped, limits = LIMITS, journalOf = (key) => openJournal(state, key) }) => onDisk(() => {
  // WHY: the reservations are read before the journals. An object is registered before it is reserved, so each of them must have a record by then.
  const present = Map.groupBy(reservationsIn(state), ({ task }) => task);
  const keys = taskKeysIn(state);
  const settled = keys.map((key) => ({ key, ...settleTask(state, journalOf(key), present.get(key) ?? [], { isStopped, limits }) }));
  const unknown = Array.from(present.keys()).filter((key) => !keys.includes(key));
  return {
    ok: true,
    corrected: settled.reduce((sum, { corrected }) => sum + corrected, 0),
    unmeasured: settled.flatMap(({ key, unmeasured }) => unmeasured.map((object) => ({ task: key, object }))),
    unproven: [...settled.filter(({ isProven }) => !isProven).map(({ key }) => key), ...unknown],
  };
});
