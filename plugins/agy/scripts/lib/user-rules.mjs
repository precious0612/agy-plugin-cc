// SPDX-License-Identifier: Apache-2.0
/** @file Reads what the user's own settings of agy forbid or ask about when files are read, and tells which places of a project that closes. It changes no setting. */

import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { storedOrNull } from './path-trust.mjs';
import { refuse } from './refusal.mjs';
import { folded } from './view-rule.mjs';

// The settings of the command line, and the ones that it shares with the app.
const SETTINGS = Object.freeze([['.gemini', 'antigravity-cli', 'settings.json'], ['.gemini', 'config', 'config.json']]);
const MOST_BYTES = 1024 * 1024;

// WHY: nobody can answer a question during a run, so a place that agy would ask about is as closed as one that it denies.
const CLOSING = Object.freeze(['deny', 'ask']);
const ACTION = 'read_file(';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const unreadable = () => refuse('limit_unknown', 'The settings of agy cannot be read, so its rules on reading files are not known.', 'Correct the settings file of agy.');

const textIn = (path) => {
  try {
    const bytes = readFileSync(path);
    return bytes.length > MOST_BYTES ? undefined : bytes.toString('utf8');
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? '{}' : undefined;
  }
};

const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Lists the closing rules of one settings file.
 *
 * @param {string} path - The file; a missing one holds no rule.
 * @returns {string[] | null} The rules, or null when the file or one of its lists has another form than expected.
 */
const closingRulesIn = (path) => {
  const text = textIn(path);
  const value = text === undefined ? undefined : parsed(text);
  if (!isObject(value)) return null;
  const holders = [value.permissions, value.userSettings?.globalPermissionGrants].filter((holder) => holder !== undefined && holder !== null);
  if (!holders.every(isObject)) return null;
  const lists = holders.flatMap((holder) => CLOSING.map((kind) => holder[kind] ?? []));
  return lists.every((list) => Array.isArray(list) && list.every((rule) => typeof rule === 'string')) ? lists.flat() : null;
};

const segmentsOf = (path) => path.split('/').filter((segment) => segment !== '' && segment !== '.');
const beginsWith = (path, start) => start.every((segment, index) => path[index] !== undefined && folded(segment) === folded(path[index]));

/**
 * Finds the place of a project that a path closes.
 *
 * @param {string} path - An absolute path.
 * @param {string} workspace - The project folder.
 * @returns {string | null} The place in the project, an empty text for all of it, or null for a path elsewhere.
 */
const placeIn = (path, workspace) => {
  const [named, project] = [path, workspace].map(segmentsOf);
  if (beginsWith(project, named)) return '';
  return beginsWith(named, project) ? named.slice(project.length).join('/') : null;
};

// Follows the links of the part of a path that exists.
const storedAsFarAsThere = (path) => storedOrNull(path) ?? posix.join(storedAsFarAsThere(posix.dirname(path)), posix.basename(path));

// Null stands for a rule that has nothing to do with reading files, undefined for one that nobody can interpret for sure.
const targetOf = (rule) => {
  const plain = rule.trim();
  if (!plain.startsWith('read_file')) return null;
  if (!plain.startsWith(ACTION) || !plain.endsWith(')')) return undefined;
  const target = plain.slice(ACTION.length, -1).trim();
  if (target === '*') return '/';
  return target === '' || /[*?[\]{}]/.test(target) ? undefined : target;
};

/**
 * Lists the places of a project that the user's own rules of agy close for reading.
 *
 * agy documents such a rule as a file or a folder with everything below it, named absolutely or from
 * the project on, and no pattern. A rule with a pattern is therefore not guessed at.
 *
 * @param {string} home - The home folder of the user.
 * @param {string} workspace - The project folder.
 * @returns {{ok: true, closed: string[]} | import('./refusal.mjs').Refusal} The places inside the project, without a slash at the end; or the refusal when the rules are not clear or close the whole project.
 */
export const closedToAgents = (home, workspace) => {
  const files = SETTINGS.map((segments) => closingRulesIn(join(home, ...segments)));
  if (files.includes(null)) return unreadable();
  const targets = files.flat().map(targetOf).filter((target) => target !== null);
  if (targets.includes(undefined)) return refuse('limit_unknown', 'A deny or ask rule of agy on reading files holds a pattern, and agy documents no patterns there.', 'Name files or folders in that rule.');
  const absolute = targets.map((target) => (target === '~' || target.startsWith('~/') ? `${home}${target.slice(1)}` : posix.resolve(workspace, target)));
  // WHY: the rule and the installation can name the same folder by different ways, for example through a link.
  const named = absolute.flatMap((path) => [path, storedAsFarAsThere(path)]);
  const projects = [workspace, storedAsFarAsThere(workspace)];
  const closed = Array.from(new Set(named.flatMap((path) => projects.map((project) => placeIn(path, project))).filter((place) => place !== null)));
  return closed.includes('') ? refuse('right_not_granted', 'A deny or ask rule of agy closes the whole project for reading.', 'Change that rule in the settings of agy, or submit without the right to read.') : { ok: true, closed };
};
