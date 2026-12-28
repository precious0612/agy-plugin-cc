// SPDX-License-Identifier: Apache-2.0
/** @file Names every place of a task inside the data folder. No other module decides where its material lies. */

import { dirname, join } from 'node:path';
import { PROJECT } from './run-rules.mjs';

// The folder of each kind of material. The control records and what is kept lie in the state folder; whatever a run may write lies beside it.
const FOLDERS = Object.freeze({
  exchange: ['state', 'exchange'],
  log: ['state', 'logs'],
  snapshot: ['state', 'snapshots'],
  changeset: ['state', 'snapshots'],
  recovery: ['state', 'snapshots'],
  run: ['work', '.'],
  copy: ['work', '.'],
});

/** The kinds of material that a task can own. */
export const CLASSES = Object.freeze(Object.keys(FOLDERS));

/**
 * Names the folder that holds the folders of all tasks.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @returns {string} The folder, which need not exist.
 */
export const tasksFolder = (state) => join(state.folder, 'tasks');

/**
 * Names the folder of a task in one of the two areas.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} key - The key of the task.
 * @param {'state' | 'work'} area - The area.
 * @returns {string} The folder, which need not exist.
 */
export const areaFolder = (state, key, area) => (area === 'work' ? join(dirname(state.folder), 'work', key) : join(tasksFolder(state), key));

/**
 * Names the folder of the control records of a task.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} key - The key of the task.
 * @returns {string} The folder, which need not exist.
 */
export const journalFolder = (state, key) => join(areaFolder(state, key, 'state'), 'journal');

/**
 * Names the place of an object.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} key - The key of the task.
 * @param {{class: string, path: string}} object - Its kind, which decides the folder, and its path inside of it.
 * @returns {string} The place.
 */
export const objectPlace = (state, key, { class: kind, path }) => {
  const [area, folder] = FOLDERS[kind];
  return join(areaFolder(state, key, area), folder, path);
};

const isWithin = (one, other) => one === other || one.startsWith(`${other}/`);

/**
 * Tells whether two objects of a task would lie in the same place, or one inside the other.
 *
 * @param {{class: string, path: string}} one - An object.
 * @param {{class: string, path: string}} other - Another one.
 * @returns {boolean} True when they cannot both exist.
 */
export const collide = (one, other) => FOLDERS[one.class].join('/') === FOLDERS[other.class].join('/') && (isWithin(one.path, other.path) || isWithin(other.path, one.path));

/**
 * Finds the object of a place in what the records of a task say.
 *
 * @param {import('./task-records.mjs').TaskView} view - What the records say.
 * @param {{class: string, path: string}} place - The kind and the path.
 * @returns {import('./task-records.mjs').TaskObject | undefined} The object, or nothing when none has this place now.
 */
export const objectAt = ({ objects }, { class: kind, path }) => objects.find((entry) => entry.state !== 'withdrawn' && entry.class === kind && entry.path === path);

/**
 * What an attempt leaves, each with its kind, its shape and its path.
 *
 * @typedef {Readonly<{class: string, shape: 'file' | 'tree', path: string}>} Place
 */

/** @type {(attempt: number) => Place} The answer of agy, with what it was given and how the run ended. */
export const answerOf = (attempt) => Object.freeze({ class: 'exchange', shape: 'file', path: `answer-${attempt}.json` });

/** @type {(attempt: number) => Place} What became of the announced commands. */
export const resultsOf = (attempt) => Object.freeze({ class: 'exchange', shape: 'file', path: `commands-${attempt}.json` });

/** @type {(attempt: number) => Place} The masked log of agy. */
export const logOf = (attempt) => Object.freeze({ class: 'log', shape: 'file', path: `agy-${attempt}.txt` });

/** @type {(attempt: number) => Place} What the project was like before the attempt, and afterwards what changed in it meanwhile. */
export const checkOf = (attempt) => Object.freeze({ class: 'snapshot', shape: 'file', path: `check-${attempt}.json` });

/** @type {(attempt: number) => Place} The sealed set of what a task changed in its copy of the project. */
export const changesOf = (attempt) => Object.freeze({ class: 'changeset', shape: 'file', path: `changes-${attempt}.set` });

/** @type {(attempt: number) => Place} The patch that shows them. */
export const patchPlace = (attempt) => Object.freeze({ class: 'exchange', shape: 'file', path: `changes-${attempt}.patch` });

/** @type {(attempt: number) => Place} The folder in which agy runs. */
export const runOf = (attempt) => Object.freeze({ class: 'run', shape: 'tree', path: `run-${attempt}` });

/**
 * Names the place of the copy of the project that agy reads in an attempt.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} key - The key of the task.
 * @param {number} attempt - The attempt.
 * @returns {string} The folder, which need not exist.
 */
export const copyAt = (state, key, attempt) => join(objectPlace(state, key, runOf(attempt)), 'files', PROJECT);

/** @type {(attempt: number) => Place} The folder in which the announced commands run. */
export const batchOf = (attempt) => Object.freeze({ class: 'copy', shape: 'tree', path: `commands-${attempt}` });
