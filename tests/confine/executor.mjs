// SPDX-License-Identifier: Apache-2.0
/** @file Runs a program of a test under a real confinement of the operating system, after a check that the confinement holds. */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { makeTempDir } from '../helpers.mjs';

const CHECK_LIMIT_MS = 20_000;

const seatbeltArgs = ({ writable, unreadable, network }) => {
  const names = (kind, paths) => paths.map((_, index) => `${kind}${index}`);
  const targets = (kind, paths) => names(kind, paths).map((name) => `(subpath (param "${name}"))`).join(' ');
  const values = (kind, paths) => paths.flatMap((path, index) => ['-D', `${kind}${index}=${path}`]);
  // INVARIANT: the last matching rule wins, so the denied folders come after the writable ones.
  const profile = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (literal "/dev/null") ${targets('WRITABLE', writable)})`,
    ...(unreadable.length > 0 ? [`(deny file-read* file-write* ${targets('UNREADABLE', unreadable)})`] : []),
    ...(network ? [] : ['(deny network*)']),
  ].join('\n');
  return [...values('WRITABLE', writable), ...values('UNREADABLE', unreadable), '-p', profile];
};

const bubblewrapArgs = ({ writable, unreadable, network }) => [
  // INVARIANT: the mounts apply in this order, so the denied folders come after the writable ones.
  '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev',
  ...writable.flatMap((path) => ['--bind', path, path]),
  ...unreadable.flatMap((path) => ['--perms', '0000', '--tmpfs', path]),
  ...(network ? [] : ['--unshare-net']),
];

const MECHANISMS = Object.freeze({
  darwin: { tool: '/usr/bin/sandbox-exec', argsOf: seatbeltArgs },
  linux: { tool: 'bwrap', argsOf: bubblewrapArgs },
});

const blocked = (reason) => new Error(`BLOCKED_CONFINEMENT: ${reason}`);

const CHECK_SCRIPT = 'echo ok > "$1/file"; echo ok > "$2/file"; cat "$3/marker" > "$1/leak"';

/**
 * Proves with folders of its own that the rules hold: one write must succeed, one write and one read must fail.
 *
 * @param {string} base - An empty folder for the check.
 * @param {(rules: object, command: string, args: string[]) => {command: string, args: string[]}} wrap - Builds the confined command line.
 * @returns {void}
 * @throws {Error} `BLOCKED_CONFINEMENT` when the confinement cannot start or does not hold.
 */
const checkConfinement = (base, wrap) => {
  const [inside, outside, secret] = ['inside', 'outside', 'secret'].map((name) => join(base, name));
  for (const folder of [inside, outside, secret]) mkdirSync(folder);
  writeFileSync(join(secret, 'marker'), 'synthetic marker\n');
  const { command, args } = wrap({ writable: [inside], unreadable: [secret], network: false }, '/bin/sh', ['-c', CHECK_SCRIPT, 'sh', inside, outside, secret]);
  const run = spawnSync(command, args, { encoding: 'utf8', timeout: CHECK_LIMIT_MS });
  const reason = run.error?.message ?? (run.stderr.trim() || `exit code ${run.status}`);
  if (!existsSync(join(inside, 'file'))) throw blocked(`the confined program did not run: ${reason}`);
  if (existsSync(join(outside, 'file'))) throw blocked('the confined program wrote into a folder that the rules deny');
  if (readFileSync(join(inside, 'leak'), 'utf8') !== '') throw blocked('the confined program read a folder that the rules deny');
};

/**
 * Prepares a confinement for the programs of one test.
 *
 * The confined program sees the whole file system read-only, apart from the named folders. This
 * module shares no code with the confinement of the plugin, so one mistake cannot hide in both.
 * The confinement is checked on every call, and a host without a working one makes the test fail
 * rather than skip.
 *
 * @param {import('node:test').TestContext} t - The test context, which removes the folder of the check.
 * @param {object} rules - What the program may do.
 * @param {string[]} [rules.writable] - Existing folders that the program may change.
 * @param {string[]} [rules.unreadable] - Existing folders that the program may neither read nor change, even inside a writable one.
 * @param {boolean} [rules.network] - Whether the program may use the network, loopback included; false by default.
 * @param {object} [host] - The host mechanism; the one of this machine by default.
 * @param {string} [host.platform] - The platform name of Node.js.
 * @param {string} [host.tool] - The program that sets the confinement.
 * @returns {(command: string, args: string[]) => {command: string, args: string[]}} Turns a command line into its confined form.
 * @throws {Error} `BLOCKED_CONFINEMENT` when this host cannot confine a program.
 */
export const confine = (t, { writable = [], unreadable = [], network = false }, { platform = process.platform, tool } = {}) => {
  const mechanism = MECHANISMS[platform];
  if (!mechanism) throw blocked(`no mechanism for the platform ${platform}`);
  const wrap = (rules, command, args) => ({ command: tool ?? mechanism.tool, args: [...mechanism.argsOf(rules), '--', command, ...args] });
  checkConfinement(makeTempDir(t, 'agy-test-confine-'), wrap);
  // WHY: both mechanisms compare the stored path, so a link or another letter case in a rule would name nothing.
  const stored = (paths) => paths.map((path) => realpathSync.native(path));
  const rules = { writable: stored(writable), unreadable: stored(unreadable), network };
  return (command, args) => wrap(rules, command, args);
};
