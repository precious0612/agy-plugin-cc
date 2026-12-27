// SPDX-License-Identifier: Apache-2.0
/** @file Starts a confined command line, serves the two extra descriptors that the confinement tool of Linux needs, and hands over nothing else. */

import { closeSync, existsSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { spawnDetached } from './process.mjs';

/** The descriptor on which the tool of Linux reads its system-call filter. */
export const FILTER_DESCRIPTOR = 3;

/** The descriptor on which the tool of Linux reports the first process of the namespace. */
export const REPORT_DESCRIPTOR = 4;

const OWN_DESCRIPTORS = '/proc/self/fdinfo';
const CLOSED_AT_START = 0o2000000;

/**
 * Tells from the kernel's description of a descriptor whether a started program would inherit it.
 *
 * @param {string} description - The text of `/proc/<pid>/fdinfo/<descriptor>`.
 * @returns {boolean} False only when the description says that the descriptor closes at a start.
 */
export const isInherited = (description) => {
  const flags = /^flags:\s*([0-7]+)$/m.exec(description)?.[1];
  return flags === undefined || (Number.parseInt(flags, 8) & CLOSED_AT_START) === 0;
};

const descriptionOf = (descriptor) => {
  try {
    return readFileSync(`${OWN_DESCRIPTORS}/${descriptor}`, 'utf8');
  } catch (error) {
    // WHY: the descriptor that listed the folder is closed again by now; any other error must stop the start.
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const inheritedDescriptors = () => {
  if (!existsSync(OWN_DESCRIPTORS)) return [];
  return readdirSync(OWN_DESCRIPTORS).filter((descriptor) => {
    const description = descriptionOf(descriptor);
    return description !== null && isInherited(description);
  }).map(Number);
};

/**
 * Starts a program that gets the named entries and no other open file or connection of this process.
 *
 * WHY: on Linux a program also inherits what this process itself inherited open from its host, and
 * an open descriptor ignores every rule of a confinement. Node.js cannot close it for the program,
 * so an empty device takes its place. macOS closes such descriptors by itself.
 *
 * @param {string} command - The absolute path of the program.
 * @param {string[]} args - The arguments.
 * @param {{cwd: string, env: Record<string, string>, stdio: Array<'pipe' | 'ignore' | number>}} options - The spawn options.
 * @returns {import('node:child_process').ChildProcess} The child process.
 * @throws {Error} With a `code`, when this process has no descriptor left for the program.
 */
const spawnSealed = (command, args, { cwd, env, stdio }) => {
  const inherited = new Set(inheritedDescriptors());
  const sink = openSync('/dev/null', 'r+');
  try {
    const further = Array.from({ length: Math.max(0, Math.max(0, ...inherited) + 1 - stdio.length) }, (_, index) => (inherited.has(stdio.length + index) ? sink : 'ignore'));
    const child = spawnDetached(command, args, { cwd, env, stdio: [...stdio, ...further] });
    // WHY: an error without a listener ends this process; the callers add their own listener after this one.
    child.once('error', () => {});
    if (!child.stdio) throw Object.assign(new Error('no descriptor is left for the program'), { code: 'EMFILE' });
    return child;
  } finally {
    closeSync(sink);
  }
};

const readAll = (stream) => {
  const chunks = [];
  stream.on('data', (chunk) => chunks.push(chunk));
  stream.on('error', () => {});
  return () => chunks.join('');
};

/**
 * Starts a confined program as the leader of its own process group.
 *
 * Every start of a confined program goes through this function, because a command line with a
 * filter must never start without it. When the filter does not arrive complete, the tool refuses
 * to start the program. The program itself gets neither of the two extra descriptors.
 *
 * @param {{command: string, args: string[], cwd: string, env: Record<string, string>, filter: Buffer | null}} line - The answer of `confine`.
 * @param {Array<'pipe' | 'ignore' | number>} stdio - The three standard entries.
 * @returns {{child: import('node:child_process').ChildProcess, innerPid: () => number | null}} The process, and the first process of its namespace as soon as the tool reported it; null without a namespace.
 * @throws {Error} With a `code`, when the start fails at once; a later failure arrives as the `error` event of the process.
 */
export const startConfined = ({ command, args, cwd, env, filter }, stdio) => {
  if (!filter) return { child: spawnSealed(command, args, { cwd, env, stdio }), innerPid: () => null };
  const child = spawnSealed(command, args, { cwd, env, stdio: [...stdio, 'pipe', 'pipe'] });
  const [channel, report] = [child.stdio[FILTER_DESCRIPTOR], child.stdio[REPORT_DESCRIPTOR]];
  // WHY: a tool that ends early closes the pipe; its exit already tells the caller, so the write error adds nothing.
  channel.on('error', () => {});
  channel.resume();
  channel.end(filter);
  const reported = readAll(report);
  return {
    child,
    innerPid: () => {
      const pid = /"child-pid"\s*:\s*(\d+)/.exec(reported())?.[1];
      return pid ? Number(pid) : null;
    },
  };
};
