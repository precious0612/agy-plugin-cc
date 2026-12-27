// SPDX-License-Identifier: Apache-2.0
/** @file Reads the instance file of an installation without a plugin host, after finding out who could have written it. */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { parseInstance, pathProblem } from './instance.mjs';
import { ADMINISTRATOR, isInside, isSafeWay, isShared, storedOrNull, wayTo } from './path-trust.mjs';
import { refuse } from './refusal.mjs';

const MOST_BYTES = 64 * 1024;

const unbound = (reason, remedy) => refuse('instance_unbound', reason, remedy);

const readText = (path, named, user) => {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor);
    if (opened.ino !== named.ino || opened.dev !== named.dev) return { problem: 'was replaced while it was read' };
    if (!opened.isFile() || opened.size > MOST_BYTES) return { problem: `is not a plain file of at most ${MOST_BYTES} bytes` };
    if (![ADMINISTRATOR, user].includes(named.uid) || isShared(named)) return { problem: 'can be changed by others' };
    return { text: readFileSync(descriptor, 'utf8') };
  } finally {
    closeSync(descriptor);
  }
};

const isRealTime = (text) => {
  const time = Date.parse(text);
  return !Number.isNaN(time) && new Date(time).toISOString() === text.replace('Z', '.000Z');
};

const checked = (path, user, statsOf) => {
  const way = wayTo(path, statsOf);
  const named = way.at(-1);
  const above = way.slice(0, -1);
  if (!isSafeWay(above, user)) return unbound('Others can change a folder or a link on the way to the instance file.');
  const real = storedOrNull(path);
  const { text, problem } = readText(real, named, user);
  if (problem) return unbound(`The instance file ${problem}.`);
  // WHY: a component that runs as the administrator could have written the file itself, so its file proves nothing.
  const trusted = user !== ADMINISTRATOR && way.every((stats) => stats.uid === ADMINISTRATOR && (stats.isSymbolicLink() || !isShared(stats)));
  const answer = parseInstance(text, trusted);
  if (!answer.ok) return answer;
  const { dataRoot, workspaces, separate } = answer.instance;
  if (separate !== null && !isRealTime(separate.since)) return unbound('The time of the separate identity does not exist.');
  const reachable = [dataRoot, ...workspaces].map((folder) => storedOrNull(folder)).some((folder) => folder !== null && isInside(real, folder));
  return reachable ? unbound('The instance file lies in a folder that tasks can reach.', 'Keep the instance file outside of the data folder and of every workspace.') : answer;
};

/**
 * Reads an instance file.
 *
 * A file that only the administrator can change is trusted. A file of the own user is read too, but
 * the policy in it then spares no approval, because the caller could have written it.
 *
 * @param {string} path - The absolute path from the trusted start of the component.
 * @param {{user?: number, statsOf?: (path: string) => import('node:fs').Stats}} [system] - The user of this process, and how to look at a path without following a link.
 * @returns {{ok: true, instance: import('./instance.mjs').Instance} | import('./refusal.mjs').Refusal} The installation, or the refusal without any path.
 */
export const openInstanceFile = (path, { user = process.getuid?.(), statsOf = lstatSync } = {}) => {
  if (user === undefined) return unbound('This system does not tell users apart.');
  const form = pathProblem(path);
  if (form) return unbound(`The path of the instance file ${form}.`);
  try {
    return statsOf(path).isFile() ? checked(path, user, statsOf) : unbound('The instance file is a link or a folder.');
  } catch (error) {
    return unbound(`The instance file cannot be read (${error.code ?? 'unknown'}).`, 'Name an existing file that the user of the component may read.');
  }
};
