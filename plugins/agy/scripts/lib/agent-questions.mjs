// SPDX-License-Identifier: Apache-2.0
/** @file Asks agy one question that needs no model, within a time and a size, and leaves no program behind. */

import { isVersion } from './agy-versions.mjs';
import { signalGroup } from './process.mjs';

const KIB = 1024;
const MOST_ANSWER = 1024 * KIB;
const MOST_ERRORS = 64 * KIB;

/**
 * What agy answered.
 *
 * @typedef {object} Answer
 * @property {boolean} ok - Whether agy ended by itself, in time and without an error.
 * @property {string} text - What it printed, up to a limit.
 * @property {string} errors - What it wrote on its error channel, up to a limit. It can hold data of the user.
 */

/**
 * Starts agy for one question. It is a start of agy like any other.
 *
 * @param {string} program - The program.
 * @param {string[]} args - The arguments that ask.
 * @param {object} port - How to start it.
 * @param {(command: string, args: string[], options: object) => import('node:child_process').ChildProcess} port.launch - Starts a program as the leader of its own process group.
 * @param {Record<string, string>} port.env - The complete environment.
 * @param {string} port.cwd - The working folder.
 * @param {number} port.limitMs - The time limit.
 * @returns {Promise<Answer>} The answer. Its process group has got a kill by then.
 */
export const askAgent = (program, args, { launch, env, cwd, limitMs }) => new Promise((done) => {
  const child = launch(program, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const heard = { stdout: '', stderr: '' };
  const finish = (ok) => {
    clearTimeout(timer);
    // WHY: a program that the question left behind would otherwise run on.
    if (child.pid) signalGroup(child.pid, 'SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
    done({ ok, text: heard.stdout, errors: heard.stderr });
  };
  const timer = setTimeout(() => finish(false), limitMs);
  for (const [name, most] of [['stdout', MOST_ANSWER], ['stderr', MOST_ERRORS]]) {
    child[name]?.setEncoding('utf8').on('data', (chunk) => {
      if (heard[name].length < most) heard[name] += chunk;
    });
  }
  child.once('error', () => finish(false));
  child.once('close', (code) => finish(code === 0));
});

/**
 * Reads the version from an answer.
 *
 * @param {Answer} answer - The answer.
 * @returns {string | null} The version, or null when agy did not print exactly one.
 */
export const versionIn = ({ ok, text }) => {
  const version = text.trim();
  return ok && isVersion(version) ? version : null;
};
