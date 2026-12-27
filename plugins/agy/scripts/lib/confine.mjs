// SPDX-License-Identifier: Apache-2.0
/** @file Turns a program and its confinement rules into a command line that this host enforces, or refuses. */

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { bubblewrapArgs } from './confine-bubblewrap.mjs';
import { isWithin, rulesProblem } from './confine-rules.mjs';
import { seatbeltArgs } from './confine-seatbelt.mjs';

/** The code of every refusal for want of a confinement. */
export const CONFINEMENT_UNAVAILABLE = 'confinement_unavailable';

/**
 * A refusal: nothing may start.
 *
 * @typedef {object} ConfinementRefusal
 * @property {false} ok - Always false.
 * @property {'confinement_unavailable'} code - The stable code.
 * @property {string} reason - The reason in one sentence, without any path of the user.
 */

/**
 * Builds a refusal.
 *
 * @param {string} reason - The reason, without any path of the user.
 * @returns {ConfinementRefusal} The refusal.
 */
export const refusal = (reason) => ({ ok: false, code: CONFINEMENT_UNAVAILABLE, reason });

const missingTarget = ({ read, write, keep, deny }) =>
  [...keep, ...deny].some(({ path, kind }) => kind === 'absent' && [...read, ...write].some((grant) => isWithin(path, grant)));

// WHY: the tools are fixed system paths, because a search along PATH could find a program that confines nothing.
const MECHANISMS = Object.freeze({
  darwin: { provider: 'sandbox-exec', tools: ['/usr/bin/sandbox-exec'], argsOf: seatbeltArgs, problemOf: () => null },
  linux: {
    provider: 'bubblewrap',
    tools: ['/usr/bin/bwrap', '/usr/local/bin/bwrap'],
    // WHY: a missing path cannot carry a mount, so whatever appears there later would be open.
    argsOf: ({ deny, ...rules }, program) => bubblewrapArgs({ ...rules, deny: deny.filter(({ kind }) => kind !== 'absent') }, program),
    problemOf: (rules) => (missingTarget(rules) ? 'a protected path inside a granted folder does not exist' : null),
  },
});

/**
 * Resolves a path to the form that the file system stores, with every link followed and the stored letter case.
 *
 * @param {string} path - An absolute path; its parent folder exists.
 * @returns {import('./confine-rules.mjs').GuardedPath} The stored path and what exists there.
 * @throws {Error} When the parent folder cannot be resolved or a link leads nowhere.
 */
export const storedPath = (path) => {
  if (!lstatSync(path, { throwIfNoEntry: false })) return { path: join(realpathSync.native(dirname(path)), basename(path)), kind: 'absent' };
  const stored = realpathSync.native(path);
  return { path: stored, kind: lstatSync(stored).isDirectory() ? 'folder' : 'file' };
};

/**
 * Builds the confined command line of a program.
 *
 * A successful answer says that the rules are usable and that the tool exists. It does not say
 * that the confinement holds; only `checkConfinement` shows that.
 *
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules, with stored paths.
 * @param {{command: string, args: string[], cwd: string}} program - The program and its working folder, which lies in a granted folder.
 * @param {string[]} reserved - The folders that no grant may contain: the home folder and the data root.
 * @param {{platform?: string, exists?: (path: string) => boolean}} [host] - The host; this machine by default.
 * @returns {{ok: true, provider: string, command: string, args: string[], cwd: string} | ConfinementRefusal} The command line or the refusal.
 */
export const confine = (rules, program, reserved, { platform = process.platform, exists = existsSync } = {}) => {
  const mechanism = MECHANISMS[platform];
  if (!mechanism) return refusal(`no confinement is known for the platform ${platform}`);
  const problem = rulesProblem(rules, reserved) ?? mechanism.problemOf(rules);
  if (problem) return refusal(`the confinement rules are not usable: ${problem}`);
  const command = mechanism.tools.find(exists);
  if (!command) return refusal(`${mechanism.provider} is not installed`);
  return { ok: true, provider: mechanism.provider, command, args: mechanism.argsOf(rules, program), cwd: program.cwd };
};
