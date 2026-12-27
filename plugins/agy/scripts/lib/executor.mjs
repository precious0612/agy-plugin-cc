// SPDX-License-Identifier: Apache-2.0
/** @file Runs one released command under the confinement of the command executor and reports how it ended. */

import { Buffer } from 'node:buffer';
import { lstatSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { checkConfinement } from './confine-check.mjs';
import { confine, refusal, storedPath } from './confine.mjs';
import { executorRules, isWithin } from './confine-rules.mjs';
import { startConfined } from './confine-start.mjs';
import { toolchainProblem } from './executor-toolchain.mjs';
import { pidAlive, signalGroup } from './process.mjs';

/**
 * The protected configuration of an executor. No part of it may come from a request.
 *
 * @typedef {object} ExecutorConfig
 * @property {string} home - The stored home folder of the user.
 * @property {string} dataRoot - The stored data root of the plugin.
 * @property {string} stateFolder - The folder of the control records in the data root.
 * @property {string} workFolder - The folder of the task material in the data root.
 * @property {string[]} toolchain - The tool folders that every command may read.
 * @property {string[]} searchPath - The folders in the toolchain that come first in PATH.
 */

/**
 * One command.
 *
 * @typedef {object} ExecutorCommand
 * @property {string} command - The absolute path of the program; a shell line is `/bin/sh` with `-c`.
 * @property {string[]} args - The arguments.
 * @property {string} copy - The copy of the project, which is also the working folder. It must share no file with the source.
 * @property {string} scratch - An empty folder that stands in for the home folder and the temporary folder.
 * @property {string} checkFolder - An empty private folder for the decoys of the self-check.
 * @property {number} timeoutMs - The time limit from the start of the command, 1 to 2147483647.
 * @property {number} maxOutputBytes - The bytes at the end of each output stream that the result keeps, 1 to 16 MiB.
 */

/**
 * The report of a command that did not start.
 *
 * @typedef {object} NotStarted
 * @property {false} started - Always false.
 * @property {'not_released' | 'cancelled' | 'command_unusable' | 'toolchain_refused' | 'confinement_unavailable' | 'start_failed'} code - The stable code.
 * @property {string} reason - The reason in one sentence, without any path of the user.
 */

/**
 * The report of a command that started.
 *
 * @typedef {object} Ran
 * @property {true} started - Always true.
 * @property {'exit' | 'timeout' | 'cancel'} ended - What ended the command.
 * @property {number | null} exitCode - The exit code; on Linux, 128 plus the number stands for a signal.
 * @property {string | null} signal - The signal that ended the confinement tool or, on macOS, the command.
 * @property {number} durationMs - The time from the start to the end.
 * @property {{text: string, cut: boolean}} stdout - The kept output, and whether some is missing.
 * @property {{text: string, cut: boolean}} stderr - The kept error output, and whether some is missing.
 * @property {'stopped' | 'unproven'} writers - Whether every process of the command is proven to have ended. macOS offers no such proof.
 * @property {string} provider - The confinement that held.
 * @property {string[]} limits - The known limits of that confinement.
 */

const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;
const MOST_OUTPUT_BYTES = 16 * 1024 * 1024;
const SETTLE_MS = 5_000;
const POLL_MS = 20;
const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const NATIVE = Object.freeze({ provider: confine, check: checkConfinement });

const notStarted = (code, reason) => ({ started: false, code, reason });

const isOwnFolder = (path, workFolder) => {
  try {
    return path !== workFolder && isWithin(path, workFolder) && lstatSync(path).isDirectory() && storedPath(path) === path;
  } catch {
    return false;
  }
};

const inRange = (value, most) => Number.isInteger(value) && value >= 1 && value <= most;

const isText = (value) => typeof value === 'string' && !value.includes('\0');

const commandProblem = ({ command, args, copy, scratch, checkFolder, timeoutMs, maxOutputBytes }, { workFolder }) => {
  if (!isText(command) || !command.startsWith('/')) return 'the program is not named by an absolute path';
  if (!Array.isArray(args) || !args.every(isText)) return 'the arguments are not a list of texts';
  // WHY: a copy outside the work folder could be the source of the user, which no command may change.
  if (![copy, scratch, checkFolder].every((path) => isOwnFolder(path, workFolder))) return 'a folder of the command is missing or lies outside the work folder';
  if (!inRange(timeoutMs, LONGEST_TIMEOUT_MS) || !inRange(maxOutputBytes, MOST_OUTPUT_BYTES)) return 'the time limit or the output limit is out of range';
  return null;
};

/**
 * Decides what ended a command.
 *
 * WHY: the time limit can pass while the command has already ended by itself, so a stop counts
 * only when the command died from it or never reported an end.
 *
 * @param {'timeout' | 'cancel' | null} cause - The first reason to stop the command.
 * @param {{exited: boolean, signal: string | null}} end - Whether the end was seen, and the signal that caused it.
 * @returns {'exit' | 'timeout' | 'cancel'} The end.
 */
export const endOf = (cause, { exited, signal }) => (cause && (!exited || signal === 'SIGKILL') ? cause : 'exit');

const FIRST_SPACE = 64 * 1024;

// WHY: a program says at the end what came of its work, so of a long output the end is kept.
const collect = (stream, most) => {
  const kept = { space: Buffer.alloc(Math.min(most, FIRST_SPACE)), bytes: 0, total: 0, ended: false };
  stream.on('data', (chunk) => {
    const part = chunk.subarray(-most);
    // PERF: one space that doubles up to twice the limit; a list of chunks would grow without bound when a program writes single bytes. Only a full space is shifted, so no byte moves for each chunk.
    if (kept.bytes + part.length > 2 * most) {
      kept.space.copyWithin(0, kept.bytes - most, kept.bytes);
      kept.bytes = most;
    }
    if (kept.bytes + part.length > kept.space.length) kept.space = Buffer.concat([kept.space], Math.min(2 * most, Math.max(kept.space.length * 2, kept.bytes + part.length)));
    part.copy(kept.space, kept.bytes);
    kept.bytes += part.length;
    kept.total += chunk.length;
  });
  stream.once('end', () => {
    kept.ended = true;
  });
  stream.on('error', () => {});
  return () => ({ text: kept.space.toString('utf8', Math.max(0, kept.bytes - most), kept.bytes), cut: kept.total > most || !kept.ended });
};

const startOrFail = (line) => {
  try {
    return startConfined(line, ['ignore', 'pipe', 'pipe']);
  } catch (error) {
    return { error: error.code ?? 'unknown' };
  }
};

const until = async (holds, limitMs) => {
  const end = performance.now() + limitMs;
  while (!holds() && performance.now() < end) await new Promise((done) => setTimeout(done, POLL_MS));
  return holds();
};

/**
 * Waits for the end of a started command and stops it at its limits. The promise always settles.
 *
 * @param {import('node:child_process').ChildProcess} child - The leader of the process group.
 * @param {{timeoutMs: number, signal?: AbortSignal}} limits - The time limit and the cancel signal.
 * @returns {Promise<{cause: 'timeout' | 'cancel' | null, exited: boolean, exitCode: number | null, signal: string | null, durationMs: number, error: string | null}>} The end.
 */
const watch = (child, { timeoutMs, signal }) =>
  new Promise((done) => {
    const startedAt = performance.now();
    const state = { cause: null, end: null, timers: [], settled: false };
    const finish = () => {
      state.settled = true;
      for (const timer of state.timers) clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
      done({ cause: state.cause, exited: false, exitCode: null, signal: null, durationMs: performance.now() - startedAt, error: null, ...state.end });
    };
    // WHY: a process that ends long after its report must not keep this process waiting.
    const later = (action, ms) => state.settled || state.timers.push(setTimeout(action, ms));
    const stop = (cause) => {
      if (state.end) return;
      state.cause ??= cause;
      signalGroup(child.pid, 'SIGKILL');
      later(finish, SETTLE_MS);
    };
    const cancel = () => stop('cancel');
    child.once('error', (error) => {
      state.end = { error: error.code ?? 'unknown' };
      finish();
    });
    child.once('exit', (exitCode, endSignal) => {
      state.end = { exited: true, exitCode, signal: endSignal, durationMs: performance.now() - startedAt };
      // WHY: members of the group that the command left behind would otherwise keep running and hold the output open.
      signalGroup(child.pid, 'SIGKILL');
      later(finish, SETTLE_MS);
    });
    child.once('close', () => state.end && finish());
    later(() => stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', cancel);
  });

/**
 * Creates the executor of a component.
 *
 * A command starts only with a release from the same executor. A release lives in the memory of the
 * component and works once, also when the start fails, so no file and no copy of it can start
 * anything.
 *
 * @param {ExecutorConfig} config - The protected configuration.
 * @param {{provider: Function, check: Function}} [isolation] - The confinement and its self-check; the ones of this plugin by default.
 * @returns {{release: (command: ExecutorCommand) => object, run: (release: object, options?: {signal?: AbortSignal}) => Promise<NotStarted | Ran>}} The two operations.
 */
export const createExecutor = (config, isolation = NATIVE) => {
  const { home, dataRoot, stateFolder, toolchain, searchPath } = config;
  const released = new WeakMap();
  const provide = (rules, program) => isolation.provider(rules, program, [home, dataRoot]);

  const release = (command) => {
    const ticket = Object.freeze({});
    released.set(ticket, structuredClone(command));
    return ticket;
  };

  const run = async (ticket, { signal } = {}) => {
    const command = released.get(ticket);
    released.delete(ticket);
    if (!command) return notStarted('not_released', 'the command has no valid release');
    if (signal?.aborted) return notStarted('cancelled', 'the command was cancelled before its start');
    const problem = commandProblem(command, config);
    if (problem) return notStarted('command_unusable', problem);
    // WHY: a sign-in or an installer can change a tool folder at any time, so every command looks again.
    const refused = await toolchainProblem(config);
    if (refused) return notStarted('toolchain_refused', refused);
    if (signal?.aborted) return notStarted('cancelled', 'the command was cancelled before its start');

    const { copy, scratch } = command;
    const rules = executorRules({ copy, scratch, toolchain, stateFolder });
    const proof = await isolation.check(provide, rules, command.checkFolder).catch(() => refusal('the self-check of the confinement failed'));
    if (!proof.ok) return notStarted('confinement_unavailable', proof.reason);
    const env = { PATH: [...searchPath, ...SYSTEM_PATH].join(':'), HOME: scratch, TMPDIR: scratch, LANG: 'C' };
    const line = provide(rules, { command: command.command, args: command.args, cwd: copy, env });
    if (!line.ok) return notStarted('confinement_unavailable', line.reason);
    // INVARIANT: nothing waits between this question and the start, so a cancel cannot slip in between.
    if (signal?.aborted) return notStarted('cancelled', 'the command was cancelled before its start');

    const started = startOrFail(line);
    if (started.error) return notStarted('start_failed', `the program could not start: ${started.error}`);
    const { child, innerPid } = started;
    const [stdout, stderr] = [child.stdout, child.stderr].map((stream) => collect(stream, command.maxOutputBytes));
    const end = await watch(child, { timeoutMs: command.timeoutMs, signal });
    if (end.error) return notStarted('start_failed', `the program could not start: ${end.error}`);
    // WHY: on Linux the first process of the namespace ends last, and the kernel ends every other one with it.
    const first = innerPid();
    const stopped = first !== null && (await until(() => !pidAlive(first), SETTLE_MS));
    return {
      started: true,
      ended: endOf(end.cause, end),
      exitCode: end.exitCode,
      signal: end.signal,
      durationMs: Math.round(end.durationMs),
      stdout: stdout(),
      stderr: stderr(),
      writers: stopped ? 'stopped' : 'unproven',
      provider: line.provider,
      limits: line.limits,
    };
  };

  return Object.freeze({ release, run });
};
