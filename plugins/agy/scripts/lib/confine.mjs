// SPDX-License-Identifier: Apache-2.0
/** @file Turns a program and its confinement rules into a command line that this host enforces, or refuses. */

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { bubblewrapArgs } from './confine-bubblewrap.mjs';
import { isWithin, rulesProblem } from './confine-rules.mjs';
import { seatbeltArgs } from './confine-seatbelt.mjs';
import { seccompFilter } from './confine-seccomp.mjs';

/** The code of every refusal for want of a confinement. */
export const CONFINEMENT_UNAVAILABLE = 'confinement_unavailable';

/**
 * A program to start. Its environment is always named, because the confinement does not filter it:
 * a start without one would hand over every variable of the component.
 *
 * @typedef {object} ConfinedProgram
 * @property {string} command - The absolute path of the program.
 * @property {string[]} args - The arguments.
 * @property {string} cwd - The working folder.
 * @property {Record<string, string>} env - The complete environment of the program.
 */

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

/** The known ways out that a mechanism cannot close. A caller must show them with every ability that rests on it. */
export const LIMITS = Object.freeze({
  /** The start environment and the arguments of other programs of the same user are readable. */
  PROCESS_ENVIRONMENTS: 'process_environments_readable',
});

// WHY: the tools are fixed system paths, because a search along PATH could find a program that confines nothing.
const MECHANISMS = Object.freeze({
  // WHY: a missing path has no stored name yet, so a file with another letter case could take its place.
  darwin: { provider: 'sandbox-exec', tools: ['/usr/bin/sandbox-exec'], argsOf: seatbeltArgs, filterFor: () => null, guardable: ['file', 'folder'], limits: [LIMITS.PROCESS_ENVIRONMENTS] },
  // WHY: Linux drops the protection of a single file as soon as an editor outside saves the file by replacing it.
  linux: { provider: 'bubblewrap', tools: ['/usr/bin/bwrap', '/usr/local/bin/bwrap'], argsOf: bubblewrapArgs, filterFor: seccompFilter, needsFilter: true, guardable: ['folder'], limits: [] },
});

/**
 * Resolves the path of a grant to the form that the file system stores, with every link followed and the stored letter case.
 *
 * @param {string} path - An absolute path that exists.
 * @returns {string} The stored path.
 * @throws {Error} When the path does not exist or cannot be resolved.
 */
export const storedPath = (path) => realpathSync.native(path);

/**
 * Resolves a path that must stay protected, and tells what exists there.
 *
 * A link stays a link, because the program could replace the link and leave its target alone.
 *
 * @param {string} path - An absolute path; its parent folder exists.
 * @returns {import('./confine-rules.mjs').GuardedPath} The stored path and what exists there.
 * @throws {Error} When the parent folder cannot be resolved.
 */
export const guardedPath = (path) => {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found || found.isSymbolicLink()) return { path: join(storedPath(dirname(path)), basename(path)), kind: found ? 'link' : 'absent' };
  return { path: storedPath(path), kind: found.isDirectory() ? 'folder' : 'file' };
};

const toolOf = (mechanism, { arch, exists }) => {
  const command = mechanism.tools.find(exists);
  if (!command) return refusal(`${mechanism.provider} is not installed`);
  const filter = mechanism.filterFor(arch);
  if (mechanism.needsFilter && !filter) return refusal(`no system-call filter is known for the processor ${arch}`);
  return { ok: true, provider: mechanism.provider, limits: mechanism.limits, command, filter };
};

const unknownPlatform = (platform) => refusal(`no confinement is known for the platform ${platform}`);

/**
 * Looks which confinement this host has, and starts nothing.
 *
 * @param {{platform?: string, arch?: string, exists?: (path: string) => boolean}} [host] - The host; this machine by default.
 * @returns {{ok: true, provider: string, limits: string[]} | ConfinementRefusal} The tool that is there, which proves nothing about how it works, or the refusal.
 */
export const confinementHere = ({ platform = process.platform, arch = process.arch, exists = existsSync } = {}) => {
  const mechanism = MECHANISMS[platform];
  const found = mechanism ? toolOf(mechanism, { arch, exists }) : unknownPlatform(platform);
  return found.ok ? { ok: true, provider: found.provider, limits: found.limits } : found;
};

/**
 * Builds the confined command line of a program.
 *
 * A successful answer says that the rules are usable and that the tool exists. It does not say
 * that the confinement holds; only `checkConfinement` shows that.
 *
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules, with stored paths.
 * @param {ConfinedProgram} program - The program; its working folder lies in a grant.
 * @param {string[]} reserved - The folders that no grant may contain: the home folder and the data root.
 * @param {{platform?: string, arch?: string, exists?: (path: string) => boolean}} [host] - The host; this machine by default.
 * @returns {({ok: true, provider: string, limits: string[], filter: Buffer | null} & ConfinedProgram) | ConfinementRefusal} The command line for `startConfined`, with the same working folder and environment, or the refusal.
 */
export const confine = (rules, program, reserved, { platform = process.platform, arch = process.arch, exists = existsSync } = {}) => {
  const mechanism = MECHANISMS[platform];
  if (!mechanism) return unknownPlatform(platform);
  const problem = rulesProblem(rules, reserved, mechanism.guardable);
  if (problem) return refusal(`the confinement rules are not usable: ${problem}`);
  if (![...rules.read, ...rules.write].some((grant) => isWithin(program.cwd, grant))) return refusal('the working folder lies outside every grant');
  // WHY: Node.js reads a missing environment as the whole environment of this process.
  if (!program.env) return refusal('the program names no environment');
  const tool = toolOf(mechanism, { arch, exists });
  return tool.ok ? { ...tool, args: mechanism.argsOf(rules, program), cwd: program.cwd, env: program.env } : tool;
};
