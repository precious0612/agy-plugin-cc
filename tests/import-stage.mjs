// SPDX-License-Identifier: Apache-2.0
/** @file Plays a run in a copy for the tests of its changes: a synthetic project, the copy of its view, the work of the run and the sealed set. */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { importChanges } from '../plugins/agy/scripts/lib/import-changes.mjs';
import { takeChanges } from '../plugins/agy/scripts/lib/take-changes.mjs';
import { ALL, filesBelow, projectOf } from './view-stage.mjs';

/** Creates an empty file, as the component gives one for each object of a task. */
export const emptyFile = (base, name) => {
  const place = join(base, name);
  if (!existsSync(place)) writeFileSync(place, '', { mode: 0o600 });
  assert.equal(statSync(place).size, 0, 'a test that replaces the disk makes the file before');
  return place;
};

/** Gives a file that is there already as the place of a set, and notes the room that was asked for. */
export const opening = (path, asked = []) => (bytes) => {
  asked.push(bytes);
  return { ok: true, path };
};

/**
 * Lets a run work in a copy of a project and seals its changes.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {object} files - The files of the project.
 * @param {(copy: string) => void} work - The work of the run.
 * @param {{write?: string[], limits?: object}} [options] - The right to write, everything by default, and other limits.
 * @returns {Promise<{base: string, root: string, copy: string, sealed: object, set: {place: string, digest: string}, bring: (name?: string, set?: object) => Promise<object>}>} The places, the answer of the sealing, the approved set, and what imports it with a recovery file of the given name.
 */
export const runIn = async (t, files, work, { write = ['./'], limits } = {}) => {
  const { base, root, target: copy, env } = projectOf(t, files, { isRepository: false });
  const view = await takeView(root, ALL, { target: copy, env });
  assert.equal(view.ok, true, view.reason);
  work(copy);
  const place = emptyFile(base, 'changes');
  const sealed = await takeChanges(copy, view.manifest, { write, open: opening(place), limits });
  const set = { place, digest: sealed.digest };
  const bring = (name = 'recovery', other = set) => importChanges(root, other, { recovery: emptyFile(base, name) });
  return { base, root, copy, sealed, set, bring };
};

/**
 * Tells the content and the executable bit of every file below a folder.
 *
 * @param {string} root - The folder.
 * @returns {Record<string, string>} One entry for each path.
 */
export const stateBelow = (root) => Object.fromEntries(filesBelow(root).map((path) => [path, `${(statSync(join(root, path)).mode & 0o100) === 0 ? '-' : 'x'} ${readFileSync(join(root, path), 'latin1')}`]));
