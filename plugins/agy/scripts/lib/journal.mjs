// SPDX-License-Identifier: Apache-2.0
/** @file Keeps the journal of one task: adds one record after another, and finds out at every look whether an earlier one was changed, lost or taken back. */

import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJson } from './canonical.mjs';
import { onDisk, privateFolder, removeEmpty } from './private-folder.mjs';
import { EMPTY_HEAD, linked } from './record-chain.mjs';
import { refuse } from './refusal.mjs';
import { LIMITS } from './space-rule.mjs';
import { createLinked, flushFolder, readChecked } from './state.mjs';
import { areaFolder, journalFolder, tasksFolder } from './task-places.mjs';
import { emptyView, follow, hasRoom, isTaskRecord } from './task-records.mjs';

const VERSION = 1;
const RECORD_BYTES = 16 * 1024 * 1024;
const RECORD_FILE = /^\d{6}\.json$/;
const TASK_FOLDER = /^[0-9a-f]{64}$/;

const nameOf = (number) => `${String(number).padStart(6, '0')}.json`;
const textOf = (previous, record) => `${canonicalJson({ version: VERSION, previous, record })}\n`;
const isEntry = (value) => value?.version === VERSION && typeof value.previous === 'string' && Object.keys(value).length === 3 && isTaskRecord(value.record);

const namesIn = (folder) => {
  try {
    // WHY: a name with a dot in front is a record that is still being written, or one that a crash cut off before it counted.
    return readdirSync(folder).filter((name) => !name.startsWith('.'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

const factsOf = ({ uid, mode, mtimeMs, ctimeMs }) => ({ uid, mode, modified: mtimeMs, changed: ctimeMs });

/**
 * Lists the keys of all tasks that have records.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @returns {string[]} The keys.
 */
export const taskKeysIn = (state) => namesIn(tasksFolder(state)).filter((name) => TASK_FOLDER.test(name));

/**
 * What one look at a journal shows.
 *
 * @typedef {object} Look
 * @property {true} ok - Marks success.
 * @property {import('./task-records.mjs').TaskRecord[]} records - All records in their order.
 * @property {import('./task-records.mjs').TaskView} view - What they say together.
 * @property {string} head - The head of the chain.
 * @property {number} bytes - The size of all records.
 * @property {number} compared - How many of the first records were compared with the memory of this program. For the others only their inner chain was checked, which whoever can write there could have built anew.
 * @property {ReadonlySet<number>} trusted - The places of the records that this program wrote itself.
 * @property {number} foreign - The number of the other records. A forged one cannot be told from one of another run of the component.
 * @property {{uid: number, mode: number, modified: number, changed: number}[]} files - What the system says about each record.
 * @property {{uid: number, mode: number}[]} folders - What the system says about the folders above the records.
 */

/**
 * Answers with a record that shall follow, or with anything else, which ends the call and is its answer.
 *
 * @typedef {(look: Look) => {record: import('./task-records.mjs').TaskRecord} | object} Decide
 */

/**
 * What a program remembers of a journal: how many records it has seen, and the head of the chain after the last of them.
 *
 * @typedef {Readonly<{count: number, head: string}>} Memory
 */

/** @type {Memory} */
const NOTHING_KNOWN = Object.freeze({ count: 0, head: EMPTY_HEAD });

/**
 * The journal of one task, with the memory of this program about it.
 *
 * @typedef {object} Journal
 * @property {string} key - The key of the task.
 * @property {() => Look | import('./refusal.mjs').Refusal} look - Reads and checks everything.
 * @property {(decide: Decide) => object} append - Adds the record that `decide` gives after a look. When another program was faster, `decide` is asked again. A refusal with `recorded: true` means that the record counts, but that the disk has not confirmed it.
 * @property {(decide: Decide) => object} preview - Answers like `append`, and writes nothing.
 * @property {() => {ok: true} | import('./refusal.mjs').Refusal} confirm - Makes the records that are there durable, whoever wrote them.
 * @property {() => Memory} memory - What this program remembers now, to hand it over to another one.
 */

/**
 * Opens the journal of a task. Nothing is created before the first record.
 *
 * One program opens a journal once and keeps it, because the memory about earlier looks lives in it.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} key - The key of the task.
 * @param {{limits?: import('./space-rule.mjs').Limits, memory?: Memory}} [options] - The limits of the installation, and what another program of the component remembers and handed over.
 * @returns {Readonly<Journal>} The journal.
 */
export const openJournal = (state, key, { limits = LIMITS, memory = NOTHING_KNOWN } = {}) => {
  const [tasks, own, folder] = [tasksFolder(state), areaFolder(state, key, 'state'), journalFolder(state, key)];
  const written = new Set();
  // INVARIANT: a head that was seen once must stay a part of the chain as long as this program runs.
  let known = memory;

  const added = (seen, record) => {
    const step = follow(seen.view, record);
    if (step.problem) return step;
    return {
      records: [...seen.records, record],
      view: step.view,
      head: linked(seen.head, record),
      bytes: seen.bytes + Buffer.byteLength(textOf(seen.head, record)),
    };
  };

  const readNext = (seen) => {
    const path = join(folder, nameOf(seen.records.length + 1));
    const read = readChecked(path, { maxBytes: RECORD_BYTES, validate: isEntry });
    if (read.status === 'absent') return null;
    // WHY: a record that cannot be opened now, for example because too many files are open, says nothing about its content.
    if (read.problem === 'open') return { problem: 'A record cannot be opened.', code: 'state_unavailable' };
    if (read.status === 'invalid') return { problem: 'A record cannot be read.' };
    if (read.value.previous !== seen.head) return { problem: 'A record does not follow the one before it.' };
    const next = added(seen, read.value.record);
    const held = next.records?.length === known.count ? next.head === known.head : seen.held;
    return next.problem ? next : { ...next, held, files: [...seen.files, factsOf(lstatSync(path))] };
  };

  const readFrom = (start) => {
    let seen = start;
    for (let next = readNext(seen); next !== null; next = readNext(seen)) {
      if (next.problem) return next;
      seen = next;
    }
    return seen;
  };

  const readAll = () => {
    let seen = readFrom({ records: [], view: emptyView(key), head: EMPTY_HEAD, bytes: 0, held: known.count === 0, files: [] });
    while (!seen.problem) {
      const names = namesIn(folder);
      if (names.some((name) => !RECORD_FILE.test(name))) return { problem: 'Something else lies among the records.' };
      if (names.length <= seen.records.length) return seen;
      // WHY: another program can have added a record since. Records come one after another, so the next one then exists by now.
      const more = readFrom(seen);
      if (more === seen) return { problem: 'A record is missing.' };
      seen = more;
    }
    return seen;
  };

  const look = () => onDisk(() => {
    const { held, problem, code = 'state_integrity_unproven', ...seen } = readAll();
    if (problem) return refuse(code, problem);
    if (seen.records.length < known.count) return refuse(code, 'Records were taken back.');
    if (!held) return refuse(code, 'An earlier record was changed.');
    const compared = known.count;
    known = { count: seen.records.length, head: seen.head };
    const folders = seen.records.length === 0 ? [] : [tasks, own, folder].map((path) => factsOf(lstatSync(path)));
    return { ok: true, ...seen, folders, compared, trusted: new Set(written), foreign: seen.records.length - written.size };
  });

  const hasTaskRoom = () => new Set([...taskKeysIn(state), key]).size <= limits.tasks;
  const noTaskRoom = () => refuse('quota_exceeded', 'This installation keeps the records of no further task.');

  const createFolders = () => {
    privateFolder(tasks);
    privateFolder(own);
    // WHY: the own folder exists before all are counted, so of two new tasks at the same moment at least one counts both.
    if (!hasTaskRoom()) {
      removeEmpty(own);
      return noTaskRoom();
    }
    privateFolder(folder);
    // WHY: a program that crashed can have left a folder that never reached the disk, so the whole way is flushed, whoever created it.
    for (const above of [own, tasks, state.folder, dirname(state.folder)]) flushFolder(above);
    return null;
  };

  // Decides what would follow now: an answer without a record, or the record with the journal before and after it.
  const planned = (decide) => {
    const seen = look();
    if (!seen.ok) return { answer: seen };
    const decision = decide(seen);
    const { record } = decision;
    if (record === undefined) return { answer: decision };
    if (!isTaskRecord(record)) throw new TypeError('A record does not have the form of its kind.');
    const next = added(seen, record);
    if (next.problem) return { answer: refuse('record_conflict', next.problem) };
    const [before, after] = [seen, next].map(({ records, bytes, view }) => ({ records: records.length, bytes, view }));
    if (!hasRoom(before, after, limits.journal)) return { answer: refuse('quota_exceeded', 'The records of this task leave no room for more; what is open can still be closed.', 'Go on with a new task.') };
    if (before.records === 0 && !hasTaskRoom()) return { answer: noTaskRoom() };
    return { record, seen, next };
  };

  const preview = (decide) => onDisk(() => planned(decide).answer ?? { ok: true });

  const append = (decide) => onDisk(() => {
    for (;;) {
      const { answer, record, seen, next } = planned(decide);
      if (answer) return answer;
      const at = seen.records.length;
      const full = at === 0 ? createFolders() : null;
      if (full) return full;
      if (createLinked(join(folder, nameOf(at + 1)), textOf(seen.head, record))) {
        written.add(at);
        known = { count: at + 1, head: next.head };
        const confirmed = confirm();
        return confirmed.ok ? { ok: true, record, number: at + 1 } : { ...confirmed, recorded: true };
      }
    }
  });

  const confirm = () => onDisk(() => {
    flushFolder(folder);
    return { ok: true };
  });

  return Object.freeze({ key, look, append, preview, confirm, memory: () => Object.freeze({ ...known }) });
};
