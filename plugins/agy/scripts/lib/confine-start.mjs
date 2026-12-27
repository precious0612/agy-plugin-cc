// SPDX-License-Identifier: Apache-2.0
/** @file Starts a confined command line and serves the two extra descriptors that the confinement tool of Linux needs. */

import { spawnDetached } from './process.mjs';

/** The descriptor on which the tool of Linux reads its system-call filter. */
export const FILTER_DESCRIPTOR = 3;

/** The descriptor on which the tool of Linux reports the first process of the namespace. */
export const REPORT_DESCRIPTOR = 4;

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
 */
export const startConfined = ({ command, args, cwd, env, filter }, stdio) => {
  if (!filter) return { child: spawnDetached(command, args, { cwd, env, stdio }), innerPid: () => null };
  const child = spawnDetached(command, args, { cwd, env, stdio: [...stdio, 'pipe', 'pipe'] });
  const [channel, report] = [child.stdio[FILTER_DESCRIPTOR], child.stdio[REPORT_DESCRIPTOR]];
  // WHY: a tool that ends early closes the pipe; its exit already tells the caller, so the write error adds nothing.
  channel?.on('error', () => {});
  channel?.resume();
  channel?.end(filter);
  const reported = report ? readAll(report) : () => '';
  return {
    child,
    innerPid: () => {
      const pid = reported().match(/"child-pid"\s*:\s*(\d+)/)?.[1];
      return pid ? Number(pid) : null;
    },
  };
};
