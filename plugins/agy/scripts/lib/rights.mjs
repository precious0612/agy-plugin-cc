// SPDX-License-Identifier: Apache-2.0
/** @file Defines what a run may do as a value, and compares and combines such values. */

import { inOrder } from './canonical.mjs';

/**
 * What a run may do. Everything that no field grants is out of reach.
 *
 * A path is relative to the workspace: `./` is the whole workspace, `src/` a folder with everything
 * below it, and `README.md` one file. A domain is a host name, or `*.` and a name for every host below it.
 *
 * @typedef {object} Rights
 * @property {readonly string[]} read - The files and folders that the run may read.
 * @property {readonly string[]} write - The files and folders that the run may change in its copy.
 * @property {readonly string[]} domains - The web hosts whose pages the run may read.
 * @property {boolean} commands - Whether the run may have commands executed.
 * @property {boolean} webSearch - Whether the run may search the web.
 * @property {boolean} connectors - Whether the run may use connectors.
 * @property {boolean} subagents - Whether the run may start further agents.
 * @property {boolean} extensions - Whether the run may load hooks, plugins and skills of the workspace.
 */

const WORKSPACE = './';
const PATH_LIMIT = 1024;
const HOST_LIMIT = 253;
// WHY: a request stays short enough to be shown and approved; an installation may allow more, and combined lists can grow up to that.
const ASKED_ENTRIES = 200;
const KNOWN_ENTRIES = 2000;

/**
 * Tells whether one path entry covers another.
 *
 * @param {string} outer - An entry such as `./`, `src/` or `README.md`.
 * @param {string} inner - Another entry, or a path in the workspace.
 * @returns {boolean} True when everything that `inner` means lies in `outer`.
 */
export const pathCovers = (outer, inner) => outer === WORKSPACE || outer === inner || (outer.endsWith('/') && inner.startsWith(outer));
const domainCovers = (outer, inner) => outer === inner || (outer.startsWith('*.') && inner.endsWith(outer.slice(1)));

// WHY: control characters could break or reverse a line, so a notice would show another path than the one that is meant. A path is no pattern, so `*` and `?` would grant something other than their writer expects.
const NOT_IN_PATHS = /[\p{Cc}\p{Bidi_Control}\u2028\u2029*?]/u;

const isPath = (value) => {
  if (value === WORKSPACE) return true;
  if (typeof value !== 'string' || value.length > PATH_LIMIT || !value.isWellFormed() || NOT_IN_PATHS.test(value)) return false;
  const segments = (value.endsWith('/') ? value.slice(0, -1) : value).split('/');
  // WHY: `~` alone means a home folder to many tools.
  return segments[0] !== '~' && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
};

// WHY: a name without a dot, or one that ends with digits, can mean this machine or an address in the local network.
const HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_NAMES = /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/;
const isDomain = (value) => typeof value === 'string' && value.length <= HOST_LIMIT && HOST.test(value) && !LOCAL_NAMES.test(value);

const PATHS = Object.freeze({ covers: pathCovers, isEntry: isPath, form: 'a path like README.md, a folder like src/, or ./ for the whole workspace, without patterns' });
const DOMAINS = Object.freeze({ covers: domainCovers, isEntry: isDomain, form: 'a public host name in lower case like docs.example.org, or *.example.org for every host below it' });
const LISTS = Object.freeze({ read: PATHS, write: PATHS, domains: DOMAINS });
const FLAGS = Object.freeze(['commands', 'webSearch', 'connectors', 'subagents', 'extensions']);

/** The names of all rights, lists first. */
export const RIGHT_NAMES = Object.freeze([...Object.keys(LISTS), ...FLAGS]);

/** The rights of a run that only answers to its text. */
export const NO_RIGHTS = Object.freeze({
  ...Object.fromEntries(Object.keys(LISTS).map((name) => [name, Object.freeze([])])),
  ...Object.fromEntries(FLAGS.map((name) => [name, false])),
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const valueProblem = (name, value, mostEntries) => {
  if (FLAGS.includes(name)) return typeof value === 'boolean' ? null : `the right ${name} is not true or false`;
  if (!Array.isArray(value) || value.length > mostEntries) return `the right ${name} is not a list of at most ${mostEntries} entries`;
  const wrong = Array.from(value).findIndex((entry) => !LISTS[name].isEntry(entry));
  return wrong === -1 ? null : `entry ${wrong + 1} of the right ${name} is not allowed; an entry is ${LISTS[name].form}`;
};

/**
 * Finds the first reason why a value does not describe rights.
 *
 * @param {unknown} value - The value.
 * @param {{asked?: boolean}} [form] - Whether these are the rights of a request, which may leave some out and must be short; complete rights by default.
 * @returns {string | null} The reason without any text of the value, or null for usable rights.
 */
export const rightsProblem = (value, { asked = false } = {}) => {
  if (!isObject(value)) return 'the rights are not an object';
  const names = Object.keys(value);
  if (!names.every((name) => RIGHT_NAMES.includes(name))) return `the rights name something else than: ${RIGHT_NAMES.join(', ')}`;
  if (!asked && names.length !== RIGHT_NAMES.length) return 'a right is missing';
  return names.map((name) => valueProblem(name, value[name], asked ? ASKED_ENTRIES : KNOWN_ENTRIES)).find((problem) => problem !== null) ?? null;
};

// The shortest list with the same meaning: no entry lies inside another one, in a fixed order.
const reduced = (entries, covers) => {
  const unique = [...new Set(entries)];
  return inOrder(unique.filter((entry) => !unique.some((other) => other !== entry && covers(other, entry))));
};

const narrower = (left, right, covers) => {
  if (covers(left, right)) return [right];
  return covers(right, left) ? [left] : [];
};

const meetLists = (one, two, covers) => reduced(one.flatMap((left) => two.flatMap((right) => narrower(left, right, covers))), covers);

/**
 * Combines two rights into what both allow.
 *
 * @param {Rights} one - Complete rights.
 * @param {Rights} two - Complete rights.
 * @returns {Rights} The greatest rights that exceed neither, with every list in its shortest form.
 */
export const meetRights = (one, two) => Object.freeze({
  ...Object.fromEntries(Object.entries(LISTS).map(([name, { covers }]) => [name, Object.freeze(meetLists(one[name], two[name], covers))])),
  ...Object.fromEntries(FLAGS.map((name) => [name, one[name] && two[name]])),
});

/**
 * Names the rights in which a wish goes beyond a limit.
 *
 * @param {Rights} wish - Complete rights.
 * @param {Rights} limit - Complete rights.
 * @returns {string[]} The names, in the order of `RIGHT_NAMES`; empty when the wish stays within the limit.
 */
export const exceeding = (wish, limit) =>
  RIGHT_NAMES.filter((name) => (LISTS[name]
    ? !wish[name].every((entry) => limit[name].some((outer) => LISTS[name].covers(outer, entry)))
    : wish[name] && !limit[name]));
