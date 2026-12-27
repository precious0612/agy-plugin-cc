// SPDX-License-Identifier: Apache-2.0
/** @file Opens the private state folder of one installation after checking that it is the right one, and creates nothing anywhere else. */

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { digestOf } from './canonical.mjs';
import { pathProblem } from './instance.mjs';
import { isBeyond, isInside, isSafeWay, isShared, storedOrNull, wayTo } from './path-trust.mjs';
import { createPrivateFolder, isPrivateFolder } from './private-folder.mjs';
import { refuse } from './refusal.mjs';
import { createExclusive, readChecked } from './state.mjs';
import { taskKey } from './task-identity.mjs';

const MARKER = 'instance.json';
const MARKER_BYTES = 8 * 1024;

const START_EMPTY = 'Move the state folder inside the data folder aside to start empty; its old records are not taken over.';

const unbound = (reason, remedy) => refuse('instance_unbound', reason, remedy);

const statsOrNull = (path, statsOf) => {
  try {
    return statsOf(path);
  } catch {
    return null;
  }
};

const workspaceProblem = (place, workspaces) => {
  if (workspaces.some((workspace) => pathProblem(workspace) !== null)) return unbound('A workspace is not named by an absolute path in its plain form.');
  const known = workspaces.map((workspace) => storedOrNull(workspace));
  if (known.includes(null)) return unbound('A workspace does not exist.');
  return known.some((workspace) => isInside(place, workspace) || isInside(workspace, place))
    ? unbound('The data folder and a workspace lie inside each other.', 'Work in a folder that does not hold the data of the plugin, for example in a project folder and not in the home folder.')
    : null;
};

/**
 * Looks at the data folder and at everything on the way to it, and creates nothing.
 *
 * @returns {{place: string, way: import('node:fs').Stats[]} | {refused: import('./refusal.mjs').Refusal}} The stored path, which every later step uses, or the refusal.
 */
const lookAt = (instance, { workspaces, user, statsOf }) => {
  const given = statsOrNull(instance.dataRoot, statsOf);
  if (!given?.isDirectory()) return { refused: unbound('The data folder is missing, or it is a link or a file.') };
  const place = storedOrNull(instance.dataRoot);
  const way = wayTo(instance.dataRoot, statsOf);
  const found = statsOf(place);
  if (way.at(-1).ino !== found.ino || way.at(-1).dev !== found.dev) return { refused: unbound('The data folder was replaced while it was examined.') };
  if (instance.expectedRoot !== null && storedOrNull(instance.expectedRoot) !== place) return { refused: refuse('instance_mismatch', 'The data folder belongs to another copy of this plugin.') };
  if (found.uid !== user) return { refused: unbound('The data folder belongs to another user.') };
  if (isShared(found)) return { refused: unbound('Others can write in the data folder.', 'Take the right to write from the group and from everybody on the data folder (chmod go-w).') };
  if (!isSafeWay(way.slice(0, -1), user)) return { refused: unbound('Others can change a folder or a link on the way to the data folder.', 'Take the right to write from others on every folder above the data folder, or use another place.') };
  const refused = workspaceProblem(place, [...workspaces, ...(instance.workspaces ?? [])]);
  return refused ? { refused } : { place, way };
};

const hasMarker = (folder) => statsOrNull(join(folder, MARKER), lstatSync) !== null;

const bindingProblem = (folder, marker) => {
  const path = join(folder, MARKER);
  const found = readChecked(path, { maxBytes: MARKER_BYTES });
  return found.status === 'valid' && digestOf(found.value) === digestOf(marker) ? null : refuse('instance_mismatch', 'The state folder was made for another installation or at another place.', START_EMPTY);
};

const protectedSince = ({ separate, policy }, way, user) =>
  policy.trusted && separate !== null && separate.hostUser !== user && isBeyond(way, separate.hostUser) ? Date.parse(separate.since) : null;

/**
 * The open state of an installation.
 *
 * @typedef {object} OpenState
 * @property {string} folder - The private folder, as the file system stores its path.
 * @property {string} instance - The digest that names this installation at this place in every record.
 * @property {number | null} protectedSince - The time from which on nobody but the component could change the records, in milliseconds; null without that proof.
 * @property {boolean} isPrepared - Whether the folder exists. Without it there is no record, and the other fields say what they would be.
 */

const opened = (instance, { workspaces, create, user = process.getuid?.(), statsOf = lstatSync }) => {
  if (user === undefined) return unbound('This system does not tell users apart.');
  try {
    const { place, way, refused } = lookAt(instance, { workspaces, user, statsOf });
    if (refused) return refused;
    const folder = join(place, 'state');
    if (create && statsOrNull(folder, statsOf) === null) createPrivateFolder(folder);
    const found = statsOrNull(folder, statsOf);
    const marker = { form: 'agy-state', version: 1, kind: instance.kind, id: instance.id, place };
    const stateWith = (isPrepared, stats) => ({ ok: true, state: Object.freeze({ folder, instance: digestOf(marker), protectedSince: protectedSince(instance, stats, user), isPrepared }) });
    if (found === null) return stateWith(false, way);
    if (!isPrivateFolder(found, user)) return unbound('The state folder is not a private folder of the component.', 'Make the state folder private again (chmod 700), or move it aside to start empty.');
    if (!hasMarker(folder)) {
      // WHY: tasks without a marker come from a folder whose marker was taken away, so nobody knows whose they are.
      if (existsSync(join(folder, 'tasks'))) return refuse('instance_mismatch', 'The state folder holds tasks but does not say whose they are.', START_EMPTY);
      if (!create) return stateWith(false, way);
      createExclusive(join(folder, MARKER), marker);
    }
    return bindingProblem(folder, marker) ?? stateWith(true, [...way, found]);
  } catch (error) {
    return refuse('state_unavailable', `The state folder cannot be used (${error.code ?? 'unknown'}).`);
  }
};

/**
 * Looks at the state folder of an installation and creates nothing.
 *
 * @param {import('./instance.mjs').Instance} instance - The installation.
 * @param {{workspaces: string[], user?: number, statsOf?: (path: string) => import('node:fs').Stats}} call - The circumstances, as `openState` takes them.
 * @returns {{ok: true, state: OpenState} | import('./refusal.mjs').Refusal} The state, also when every check passes and nothing was prepared here yet. Whether the folder can be written is not known then.
 */
export const lookAtState = (instance, call) => opened(instance, { ...call, create: false });

/**
 * Opens the private state folder of an installation, and creates it on demand.
 *
 * @param {import('./instance.mjs').Instance} instance - The installation.
 * @param {object} call - The circumstances of the call.
 * @param {string[]} call.workspaces - The workspaces of the host, which must not overlap the data folder.
 * @param {boolean} call.create - Whether a missing state folder is created. Nothing is created before every check has passed.
 * @param {number} [call.user] - The user of this process.
 * @param {(path: string) => import('node:fs').Stats} [call.statsOf] - How to look at a path without following a link.
 * @returns {{ok: true, state: OpenState} | import('./refusal.mjs').Refusal} The open state, or the refusal without any path.
 */
export const openState = (instance, call) => {
  const answer = opened(instance, call);
  return answer.ok && !answer.state.isPrepared ? refuse('state_unavailable', 'No task was ever submitted here.', 'Submit a task first.') : answer;
};

/**
 * Proves that the component can write its state folder, with one new object that it removes again.
 *
 * @param {OpenState} state - The open state.
 * @param {(object: string) => void | Promise<void>} announce - Announces the object before it exists; when it fails, nothing is written.
 * @returns {Promise<{ok: true} | import('./refusal.mjs').Refusal>} Success only when the object existed and is gone.
 */
export const probeState = async (state, announce) => {
  const name = `.probe-${randomBytes(8).toString('hex')}`;
  const path = join(state.folder, name);
  await announce(name);
  try {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    unlinkSync(path);
  } catch (error) {
    return refuse('state_unavailable', `The state folder does not accept a new file (${error.code ?? 'unknown'}).`);
  }
  return existsSync(path) ? refuse('state_unavailable', 'A probe file could not be removed.') : { ok: true };
};

/**
 * Names the folder of a task. Equal ids of other callers or installations lead to other folders.
 *
 * @param {OpenState} state - The open state.
 * @param {{caller: string, id: string}} task - The caller and the checked id.
 * @returns {string} The folder, which need not exist.
 */
export const taskFolder = ({ folder, instance }, { caller, id }) => join(folder, 'tasks', taskKey({ instance, caller, id }));
