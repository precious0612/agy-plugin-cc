// SPDX-License-Identifier: Apache-2.0
/** @file Decides by path alone which files of a project are protected, so that a change of them never goes unnoticed. */

import { pathCovers } from './rights.mjs';
import { folded } from './view-rule.mjs';

const GIT = '.git';
// WHY: these decide which programs git starts for the user.
const PROTECTED_IN_GIT = new Set(['config', 'config.worktree', 'hooks']);

// Folders whose whole content counts as data, at any depth.
const DATA_FOLDERS = new Set(['data', 'dataset', 'datasets', 'checkpoints', 'weights', 'research']);

const DATABASES = ['.sqlite', '.sqlite3', '.db', '.db3', '.duckdb', '.mdb', '.accdb', '.rdb'];
const DATA_SETS = ['.csv', '.tsv', '.jsonl', '.parquet', '.feather', '.arrow', '.orc', '.avro', '.h5', '.hdf5', '.npy', '.npz', '.tfrecord', '.rds', '.rdata', '.sav', '.dta', '.mat', '.nc'];
const MODELS = ['.pt', '.pth', '.ckpt', '.safetensors', '.onnx', '.gguf', '.tflite', '.keras', '.joblib', '.pkl', '.pickle', '.mlmodel'];
const ENDINGS = new Set([...DATABASES, ...DATA_SETS, ...MODELS]);
// WHY: SQLite keeps finished changes in a file beside the database until it takes them over, so the database itself can look untouched.
const SIDE_FILE = /-(?:wal|journal)$/;

const endingOf = (name) => name.slice(Math.max(0, name.lastIndexOf('.')));

/**
 * Tells whether a file is the one that Finder writes into every folder that the user opens there. It never holds data, and it proves nothing about a run.
 *
 * @param {string} name - The name of the file.
 * @returns {boolean} True for that one.
 */
export const isOfFinder = (name) => folded(name) === '.ds_store';

/**
 * Tells whether a file or link of a project is protected.
 *
 * What git ignores plays no part here, because data often lies in ignored places. A task or the
 * installation can add paths, and nothing can take one away. Large and small letters count as equal,
 * so on a disk that tells them apart more is protected than named, never less.
 *
 * A link can stand in the place of a protected folder or on the way to an added one. No link is
 * followed, so it is protected itself, together with the place it leads to.
 *
 * @param {string} path - The path of a file or link in the project, never of a folder.
 * @param {readonly string[]} added - Further files, and folders with a slash at their end.
 * @returns {boolean} True for a protected one.
 */
export const isProtected = (path, added) => {
  const plain = folded(path);
  const segments = plain.split('/');
  // In a worktree and in a submodule `.git` is a file that leads to the repository.
  const isOfGit = segments.some((name, index) => name === GIT && (index === segments.length - 1 || PROTECTED_IN_GIT.has(segments[index + 1])));
  const owner = plain.replace(SIDE_FILE, '');
  const isAdded = (entry) => pathCovers(entry, plain) || pathCovers(entry, owner) || entry.startsWith(`${plain}/`);
  const isData = segments.some((name) => DATA_FOLDERS.has(name)) && !isOfFinder(segments.at(-1));
  return isOfGit || isData || ENDINGS.has(endingOf(owner)) || added.some((entry) => isAdded(folded(entry)));
};

/**
 * Tells whether an entry belongs into a listing of the project.
 *
 * WHY: the inner data of git changes with almost every call of git, and only its protected parts
 * matter for the user. A folder that is only spelled in a similar way can hold anything, so it is listed.
 *
 * @param {string} path - The path of a file or folder in the project, without a slash at its end.
 * @returns {boolean} False for the inner data of git outside of its protected parts.
 */
export const isListed = (path) => {
  const segments = path.split('/');
  return segments.every((name, index) => name !== GIT || index === segments.length - 1 || PROTECTED_IN_GIT.has(folded(segments[index + 1])));
};
