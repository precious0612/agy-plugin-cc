// SPDX-License-Identifier: Apache-2.0
/** @file States what a confined program may reach, for agy and for the command executor, and finds rules that would grant too much. */

import { posix } from 'node:path';

/**
 * A path that stays protected even inside a granted folder.
 *
 * @typedef {object} GuardedPath
 * @property {string} path - The stored path.
 * @property {'file' | 'folder' | 'link' | 'absent'} kind - What exists there.
 */

/**
 * What a confined program may reach. Everything that no field names is out of reach.
 *
 * All paths are absolute and in the form that the file system stores, because the mechanisms of
 * the operating system compare stored paths. `deny` wins over `keep`, and `keep` over `write`.
 *
 * @typedef {object} ConfinementRules
 * @property {string[]} read - The files and folders that the program may read, besides the system folders.
 * @property {string[]} write - The folders that the program may read and change.
 * @property {GuardedPath[]} keep - Paths inside a writable folder that the program may read but not change.
 * @property {GuardedPath[]} deny - Paths that the program may neither read nor change.
 * @property {boolean} network - Whether the program may connect to other hosts and use loopback; false closes every connection.
 * @property {string[]} services - The macOS system services that the program may use, besides the lookup of users.
 */

// WHY: agy verifies TLS certificates and resolves names through these services, which no file or network rule covers. The files of the Keychain stay closed all the same.
const AGY_SERVICES = Object.freeze([
  'com.apple.SecurityServer',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.SystemConfiguration.configd',
  'com.apple.networkd',
  'com.apple.ocspd',
  'com.apple.trustd.agent',
]);

/**
 * Tells whether a path is a folder itself or lies below it.
 *
 * @param {string} path - An absolute path without a trailing slash.
 * @param {string} folder - An absolute path without a trailing slash, or `/`.
 * @returns {boolean} True for the folder itself and everything below it.
 */
export const isWithin = (path, folder) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`);

/**
 * Builds the rules for agy and everything that agy starts.
 *
 * The network stays open, because agy needs its model service and a loopback listener of its own.
 * A web domain list is therefore a rule of agy, not of the operating system.
 *
 * @param {object} task - The resolved paths of the task.
 * @param {string} task.program - The agy executable.
 * @param {string} task.view - The read-only view of the approved input.
 * @param {string} task.work - The work folder of this task.
 * @param {string} task.stateFolder - The folder of the control records.
 * @param {{read: string[], write: string[], keep: GuardedPath[]}} task.backend - The parts of agy's own folder that agy needs.
 * @returns {ConfinementRules} The rules.
 */
export const agyRules = ({ program, view, work, stateFolder, backend }) => ({
  read: [program, view, ...backend.read],
  write: [work, ...backend.write],
  keep: backend.keep,
  deny: [{ path: stateFolder, kind: 'folder' }],
  network: true,
  services: [...AGY_SERVICES],
});

/**
 * Builds the rules for a command of the confined executor: its own copy, a scratch folder, the declared toolchain and nothing else.
 *
 * @param {object} task - The resolved paths of the command.
 * @param {string} task.copy - The copy of the project that the command may change.
 * @param {string} task.scratch - The folder that stands in for the home folder and the temporary folder.
 * @param {string[]} task.toolchain - The folders of the declared tools.
 * @param {string} task.stateFolder - The folder of the control records.
 * @returns {ConfinementRules} The rules.
 */
export const executorRules = ({ copy, scratch, toolchain, stateFolder }) => ({
  read: [...toolchain],
  write: [copy, scratch],
  keep: [],
  deny: [{ path: stateFolder, kind: 'folder' }],
  network: false,
  services: [],
});

// WHY: every home folder also appears below this path, and resolving such a path keeps it. The system judges by the first name, so a rule with the second one would protect nothing.
const SECOND_NAMES = '/System/Volumes';

const isPlainPath = (path) => typeof path === 'string' && posix.isAbsolute(path) && !path.includes('\0') && posix.normalize(path) === path && (path === '/' || !path.endsWith('/'));

/**
 * Finds the first reason why rules must not be used.
 *
 * @param {ConfinementRules} rules - The rules.
 * @param {string[]} reserved - The folders that no grant may contain, such as the home folder and the data root.
 * @param {string[]} guardable - The kinds of path that the mechanism can protect inside a grant.
 * @returns {string | null} The reason without any path, or null for usable rules.
 */
export const rulesProblem = ({ read, write, keep, deny }, reserved, guardable) => {
  const guarded = [...keep, ...deny];
  const grants = [...read, ...write];
  const named = [...grants, ...guarded.map(({ path }) => path), ...reserved];
  if (!named.every(isPlainPath)) return 'a path is not absolute and normalized';
  if (named.some((path) => isWithin(path, SECOND_NAMES))) return 'a path uses the second name that macOS gives to its data volume';
  if (grants.some((grant) => ['/', ...reserved].some((folder) => isWithin(folder, grant)))) return 'a grant contains the home folder, the data root or the whole file system';
  if (grants.some((grant) => deny.some(({ path }) => isWithin(grant, path)))) return 'a grant lies inside a denied folder';
  if (read.some((path) => write.some((folder) => isWithin(path, folder)))) return 'a read-only grant lies inside a writable folder';
  if (write.some((path, index) => write.some((folder, other) => other !== index && isWithin(path, folder)))) return 'a writable folder lies inside another one';
  if (keep.some(({ path }) => !write.some((folder) => path !== folder && isWithin(path, folder)))) return 'a kept path lies outside every writable folder';
  if (guarded.some(({ path, kind }) => grants.some((grant) => isWithin(path, grant)) && !guardable.includes(kind))) return 'a protected path inside a grant is missing, a link, or of a kind that this system cannot protect';
  return null;
};
