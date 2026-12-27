// SPDX-License-Identifier: Apache-2.0
/** @file Runs one question to git with a time limit and a limit of its answer, so that no repository can make git start a program or reach another machine. */

import { spawn } from 'node:child_process';
import { delimiter } from 'node:path';
import { fixedFolders, programIn } from './find-program.mjs';

const MOST_BYTES = 64 * 1024 * 1024;

// SAFETY: a project can come from a stranger, with its own configuration of git. An empty `core.fsmonitor` switches off the program that it can name there, in old and new versions of git.
const OPTIONS = ['-c', 'core.fsmonitor='];
// SAFETY: git would fetch a missing object through a program that the project can name as well. The first variable forbids the fetch, and the second allows no way to any other machine, also in versions that do not know the first.
const NO_FETCH = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
// `check-ignore` takes no literal paths, and the messages must come in one language to be recognized. A project can name another object for each of its own, and then git would show content that no commit holds.
const SETTINGS = { ...NO_FETCH, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '0', LC_ALL: 'C' };
// WHY: many variables lead git to another repository, index or rule file, and new ones can come. So only those are handed on that name the configuration of the user and the programs of git itself.
const HANDED_ON = /^GIT_(?:CONFIG(?:_\w+)?|EXEC_PATH)$/;

// WHY: git ends with success although it could not read an ignore file, and says so only in a warning. Then nobody knows what it should have ignored.
const COMPLAINT = /^(?:warning|error|fatal): .*$/gm;

/**
 * An answer of git.
 *
 * @typedef {object} GitAnswer
 * @property {number | null} code - How git ended, or null when it is missing, could not start, took too long or said too much.
 * @property {readonly string[]} complaints - Its warnings and errors, one line each.
 * @property {Buffer} bytes - What it said.
 */

/** @type {Readonly<GitAnswer>} */
const NO_ANSWER = Object.freeze({ code: null, complaints: Object.freeze([]), bytes: Buffer.alloc(0) });

/**
 * Finds git and the environment in which it is asked.
 *
 * @param {Record<string, string | undefined>} env - The environment of the caller.
 * @returns {{git: string | null, env: Record<string, string | undefined>}} The program, or null when there is none, and its environment.
 */
export const gitFrom = (env) => ({
  git: programIn(env.PATH, 'git'),
  env: { ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_') || HANDED_ON.test(name))), ...SETTINGS, PATH: fixedFolders(env.PATH).join(delimiter) },
});

/**
 * Asks git one question. The component goes on answering meanwhile.
 *
 * @param {string} folder - The folder in which git starts.
 * @param {readonly string[]} args - The arguments.
 * @param {{git: string | null, env: Record<string, string | undefined>, until: number, input?: string}} call - The program and its environment, the moment on the clock of `performance.now()` at which the question ends, and what git reads.
 * @returns {Promise<GitAnswer>} The answer.
 */
export const ask = (folder, args, { git, env, until, input = '' }) =>
  new Promise((resolve) => {
    if (git === null) {
      resolve(NO_ANSWER);
      return;
    }
    const child = spawn(git, [...OPTIONS, ...args], { cwd: folder, env, shell: false, windowsHide: true, stdio: 'pipe' });
    const said = { stdout: [], stderr: [] };
    let size = 0;
    // WHY: where `git` is a script, a program behind it can keep the pipes open after the script has ended. Closing them ends the question in any case.
    const giveUp = () => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(NO_ANSWER);
    };
    const timer = setTimeout(giveUp, Math.max(1, Math.ceil(until - performance.now())));
    // The system can start no further program. This must come first, because then there are no pipes to listen to.
    child.on('error', giveUp);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, complaints: Buffer.concat(said.stderr).toString('utf8').match(COMPLAINT) ?? [], bytes: Buffer.concat(said.stdout) });
    });
    const listenTo = (name) => child[name]?.on('data', (chunk) => {
      size += chunk.length;
      // An answer that was cut off is none, whatever git says at its end.
      if (size > MOST_BYTES) giveUp();
      else said[name].push(chunk);
    });
    listenTo('stdout');
    listenTo('stderr');
    // A git that ends without reading breaks the pipe. How it ended tells whether that matters.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });

/**
 * Reads the entries of a list that git ends with a mark each.
 *
 * @param {GitAnswer} answer - The answer.
 * @returns {string[] | null} The entries, or null for a question that failed and for a list that was cut off.
 */
export const listOf = ({ code, bytes }) => {
  const text = bytes.toString('utf8');
  return code === 0 && (text === '' || text.endsWith('\0')) ? text.split('\0').slice(0, -1) : null;
};
