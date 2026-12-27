// SPDX-License-Identifier: Apache-2.0
/** @file Describes one installation from the only two sources that may name it: what the host resolved for this plugin, or an instance file. */

import { refuse } from './refusal.mjs';
import { NO_RIGHTS, rightsProblem } from './rights.mjs';
import { validate } from './schema-check.mjs';
import { parseTaskId } from './task-identity.mjs';

/** The name of this plugin, as the host uses it in its folders. */
const PLUGIN = 'agy';

// WHY: an approval that is never used must not open an action long after the person has turned to something else. This holds for every host.
const APPROVAL_MS = 10 * 60 * 1000;

/**
 * One installation. No request can supply any part of it.
 *
 * @typedef {object} Instance
 * @property {'host' | 'file'} kind - Where the binding comes from.
 * @property {string} id - The name of the installation.
 * @property {string} dataRoot - The folder that the installation keeps its data in.
 * @property {string | null} expectedRoot - The folder that belongs to this copy of the plugin, where its own place shows it.
 * @property {string} caller - Who submits through this installation.
 * @property {string | null} agyPath - The program of agy that the installation names, or null to look in the usual places.
 * @property {string[] | null} workspaces - The workspaces it serves; null where the host names the workspace of each session.
 * @property {import('./rights.mjs').Rights} limits - The most that any task may do.
 * @property {{trusted: boolean, standing: import('./rights.mjs').Rights, narrower: boolean, approvalMs: number}} policy - What needs no question, whether the source is protected, and how long an approval holds in milliseconds.
 * @property {{toolchain: readonly string[], searchPath: readonly string[]}} commandTools - The folders with tools that a command may read besides those of the system, and those of them in which it looks for a program first.
 * @property {boolean} showsNotices - Whether the owner of the installation answers for it that the calling program shows each notice.
 * @property {string[] | null} verdictKeys - The keys that may sign a demanded verdict; null when none is demanded.
 * @property {{hostUser: number, since: string} | null} separate - The user of the host, when the component runs as another one, and since when that holds.
 */

const NO_TOOLS = Object.freeze({ toolchain: Object.freeze([]), searchPath: Object.freeze([]) });

const unbound = (reason) => refuse('instance_unbound', reason);

/**
 * Finds the reason why a value names no usable place.
 *
 * @param {unknown} value - The value.
 * @returns {string | null} The reason as the end of a sentence, without the value, or null for an absolute path in its plain form.
 */
export const pathProblem = (value) => {
  if (typeof value !== 'string' || value === '') return 'is missing';
  if (/\$(?:\{|[A-Z_])/.test(value)) return 'still holds a variable that nobody replaced';
  if (!value.startsWith('/')) return 'is not absolute';
  if (!value.isWellFormed() || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) return 'holds a character that no path should hold';
  const segments = value.slice(1).split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..') ? null : 'is not in its plain form';
};

// The host keeps `cache/<marketplace>/<plugin>/<version>` and `data/<plugin id>` below one folder. A copy that loads from another place shows neither.
const installedAs = (pluginRoot) => {
  const parts = pluginRoot.split('/');
  if (parts.at(-4) !== 'cache' || parts.at(-2) !== PLUGIN) return null;
  return { folder: parts.slice(0, -4).join('/'), id: `${PLUGIN}-${parts.at(-3)}`.replaceAll(/[^A-Za-z0-9_-]/g, '-') };
};

/**
 * Describes the installation that a host with plugins has started.
 *
 * @param {object} host - What the host resolved for this plugin.
 * @param {string | undefined} host.dataRoot - The data folder of the plugin.
 * @param {string} host.pluginRoot - The place of this copy of the plugin.
 * @param {number | undefined} host.user - The user id of this process.
 * @param {import('./rights.mjs').Rights} host.limits - The most that a task may do here.
 * @param {string[]} [host.seeds] - The folders with preinstalled plugins that the host itself names. A copy there keeps its data elsewhere.
 * @returns {{ok: true, instance: Instance} | import('./refusal.mjs').Refusal} The installation, or the refusal.
 */
export const hostInstance = ({ dataRoot, pluginRoot, user, limits, seeds = [] }) => {
  const problem = pathProblem(dataRoot);
  if (problem) return unbound(`The data folder from the host ${problem}.`);
  if (pathProblem(pluginRoot)) return unbound('The place of this copy of the plugin is not known.');
  if (!Number.isInteger(user)) return unbound('This system does not tell users apart.');
  const id = dataRoot.slice(dataRoot.lastIndexOf('/') + 1);
  const installed = installedAs(pluginRoot);
  if (installed ? id !== installed.id : !id.startsWith(`${PLUGIN}-`)) return refuse('instance_mismatch', 'The data folder from the host belongs to another plugin.');
  const expectedRoot = installed === null || seeds.includes(installed.folder) ? null : `${installed.folder}/data/${installed.id}`;
  const policy = Object.freeze({ trusted: false, standing: NO_RIGHTS, narrower: false, approvalMs: APPROVAL_MS });
  return { ok: true, instance: Object.freeze({ kind: 'host', id, dataRoot, expectedRoot, caller: `user-${user}`, agyPath: null, workspaces: null, limits, policy, commandTools: NO_TOOLS, showsNotices: false, verdictKeys: null, separate: null }) };
};

const TEXT = Object.freeze({ type: 'string' });
const TEXTS = Object.freeze({ type: 'array', items: TEXT });

/** The form of an instance file as a JSON Schema. */
export const INSTANCE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['version', 'instance', 'caller', 'dataRoot'],
  properties: {
    version: { type: 'integer', enum: [1] },
    instance: { ...TEXT, description: 'The name of the installation.' },
    caller: { ...TEXT, description: 'Who submits through this installation.' },
    dataRoot: { ...TEXT, description: 'An existing folder that belongs to the component.' },
    agyPath: { ...TEXT, description: 'The program of agy, when it lies neither on the search path nor in its usual folder.' },
    workspaces: { ...TEXTS, description: 'The folders that tasks may refer to. Without them, only text tasks are possible.' },
    limits: { type: 'object', description: 'The most that any task may do. A right that is not named is not granted.' },
    standing: { type: 'object', description: 'What needs no approval. It counts only in a file of the administrator.' },
    narrower: { type: 'boolean', description: 'Whether a task may start with less than asked. It counts only in a file of the administrator.' },
    toolchain: { ...TEXTS, description: 'Folders with tools that a command may read besides those of the system. Whatever lies in them can appear in its output. It counts only in a file of the administrator.' },
    searchPath: { ...TEXTS, description: 'The folders in the toolchain in which a command looks for a program first. It counts only in a file of the administrator.' },
    showsNotices: { type: 'boolean', description: 'Whether the calling program shows each notice to its user as soon as it arrives, or keeps it in its log. Without that nothing starts.' },
    verdictKeys: { ...TEXTS, description: 'The Ed25519 public keys of which one must sign a verdict before each start.' },
    separateIdentity: {
      type: 'object',
      additionalProperties: false,
      required: ['hostUser', 'since'],
      properties: { hostUser: { type: 'integer', minimum: 1 }, since: { ...TEXT, description: 'A time like 2026-12-27T00:00:00Z.' } },
      description: 'The user id of the calling host, when the component runs as another user.',
    },
  },
});

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const KEY = /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n?$/;

const contentProblem = ({ instance, caller, dataRoot, agyPath, workspaces, toolchain, searchPath, limits, standing, verdictKeys, separateIdentity }) => {
  if (!parseTaskId(instance).ok || !parseTaskId(caller).ok) return 'the names of the installation and of the caller may hold ASCII letters, digits, dots, dashes and underscores';
  const place = [dataRoot, ...workspaces, ...toolchain, ...searchPath, ...(agyPath === null ? [] : [agyPath])].map((path) => pathProblem(path)).find((problem) => problem !== null);
  if (place) return `a file or folder ${place}`;
  const right = rightsProblem(limits) ?? rightsProblem(standing);
  if (right) return right;
  if (verdictKeys !== null && (verdictKeys.length === 0 || !verdictKeys.every((key) => KEY.test(key)))) return 'a key for verdicts is not a public key in PEM form';
  return separateIdentity === null || TIME.test(separateIdentity.since) ? null : 'the time of the separate identity has another form';
};

const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * Describes the installation of an instance file.
 *
 * @param {string} text - The content of the file.
 * @param {boolean} trusted - Whether nobody but the administrator could have written it.
 * @returns {{ok: true, instance: Instance} | import('./refusal.mjs').Refusal} The installation, or the refusal.
 */
export const parseInstance = (text, trusted) => {
  const value = parsed(text);
  if (validate(INSTANCE_SCHEMA, value).length > 0) return unbound('The instance file does not have the described form.');
  const { agyPath = null, workspaces = [], limits = {}, standing = {}, narrower = false, toolchain = [], searchPath = [], showsNotices = false, verdictKeys = null, separateIdentity = null, instance: id, caller, dataRoot } = value;
  const complete = { instance: id, caller, dataRoot, agyPath, workspaces, toolchain, searchPath, limits: { ...NO_RIGHTS, ...limits }, standing: { ...NO_RIGHTS, ...standing }, verdictKeys, separateIdentity };
  const problem = contentProblem(complete);
  if (problem) return unbound(`The instance file cannot be used: ${problem}.`);
  const policy = Object.freeze({ trusted, standing: complete.standing, narrower, approvalMs: APPROVAL_MS });
  return { ok: true, instance: Object.freeze({ kind: 'file', id, dataRoot, expectedRoot: null, caller, agyPath, workspaces, limits: complete.limits, policy, commandTools: trusted ? Object.freeze({ toolchain, searchPath }) : NO_TOOLS, showsNotices, verdictKeys, separate: separateIdentity }) };
};
