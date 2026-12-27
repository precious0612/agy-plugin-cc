// SPDX-License-Identifier: Apache-2.0
/** @file Builds a state folder with prepared tasks and runs several programs on it at once, for the tests of the journal and of the space. */

import { spawn } from 'node:child_process';
import fs, { existsSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { authorize } from '../plugins/agy/scripts/lib/authorize.mjs';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { keepForm } from '../plugins/agy/scripts/lib/prepared-form.mjs';
import { LIMITS } from '../plugins/agy/scripts/lib/space-rule.mjs';
import { seal } from '../plugins/agy/scripts/lib/submission.mjs';
import { NOW, circumstances, requestOf } from './authorization-stage.mjs';
import { stageOf } from './instance-stage.mjs';

const WORKER = fileURLToPath(new URL('records-worker.mjs', import.meta.url));

/** The clock of the tests, in milliseconds. */
export const clock = () => NOW;

/**
 * Seals a request for an open state.
 *
 * @param {object} state - The open state.
 * @param {object} [fields] - The fields of the request.
 * @param {string} [caller] - Who submits it.
 * @returns {object} The sealed form.
 */
export const formFor = (state, fields, caller = 'user-1') => {
  const request = requestOf(fields);
  return seal({ instance: state.instance, caller, workspace: '/work/project' }, request, authorize(request, circumstances()));
};

/**
 * Replaces some limits and keeps the others.
 *
 * @param {object} fields - The limits that differ.
 * @returns {object} All limits.
 */
export const limitsWith = (fields) => ({ ...LIMITS, ...fields });

/**
 * Opens a new state folder.
 *
 * @param {import('node:test').TestContext} t - The test, which removes the folder at its end.
 * @returns {object} The open state.
 */
export const stateOf = (t) => {
  const { host, open } = stageOf(t);
  return open(host('home')).state;
};

/**
 * Prepares a task and keeps its journal open.
 *
 * @param {object} state - The open state.
 * @param {object} [options] - The fields of the request, the limits and the clock.
 * @returns {{journal: object, form: object, key: string}} The journal, the sealed form and the key of the task.
 */
export const taskIn = (state, { fields, limits = LIMITS, now = clock } = {}) => {
  const form = formFor(state, fields);
  const journal = openJournal(state, form.task.key, { limits });
  const kept = keepForm(state, journal, form, { requestId: null, limits, now });
  if (!kept.ok) throw new Error(`the form of the test is not kept: ${kept.code}, ${kept.reason}`);
  return { journal, form, key: form.task.key };
};

/**
 * Lists the reservations as they lie on the disk.
 *
 * @param {object} state - The open state.
 * @returns {string[]} Their names in order.
 */
export const reservationsIn = (state) => {
  const folder = join(state.folder, 'space');
  return existsSync(folder) ? readdirSync(folder).sort((one, two) => (one < two ? -1 : 1)) : [];
};

/**
 * Replaces one function of the file system while something runs, for every module.
 *
 * @template T
 * @param {string} name - The name of the function in `node:fs`.
 * @param {(original: () => any, ...args: any[]) => any} replacement - Gets the call as it would happen, and its arguments.
 * @param {() => T} act - What runs meanwhile.
 * @returns {T} The answer of `act`.
 */
export const withDisk = (name, replacement, act) => {
  const original = fs[name];
  fs[name] = (...args) => replacement(() => original(...args), ...args);
  syncBuiltinESMExports();
  try {
    return act();
  } finally {
    fs[name] = original;
    syncBuiltinESMExports();
  }
};

const CHANGES = ['openSync', 'writeFileSync', 'fsyncSync', 'fchmodSync', 'chmodSync', 'linkSync', 'unlinkSync', 'mkdirSync', 'rmdirSync'];

/**
 * Stops a program at one of its steps on the disk: from that step on it changes nothing any more, and no cleanup of it works.
 *
 * @param {number} step - The number of the step that is not done any more, from 1 on.
 * @param {() => void} act - What the program does.
 * @returns {boolean} Whether the program was stopped; false when it has fewer steps.
 */
export const stoppedAt = (step, act) => {
  let count = 0;
  const counting = (name) => (call, path, flags) => {
    // An open that only reads changes nothing, so it is no step.
    if (name === 'openSync' && flags !== 'wx') return call();
    count += 1;
    if (count >= step) throw new Error('stopped');
    // WHY: the test never cuts the power, so it need not wait for the disk.
    return name === 'fsyncSync' ? undefined : call();
  };
  const nested = CHANGES.reduce((inner, name) => () => withDisk(name, counting(name), inner), act);
  try {
    nested();
  } catch (error) {
    if (count < step) throw error;
  }
  return count >= step;
};

/**
 * Builds a replacement that acts at the first call that fits, and otherwise lets the disk work.
 *
 * @param {(...args: any[]) => boolean} fits - Chooses the call by its arguments.
 * @param {(call: () => any, ...args: any[]) => any} act - What happens instead; it can make the call itself.
 * @returns {(call: () => any, ...args: any[]) => any} The replacement.
 */
export const atFirst = (fits, act) => {
  let isDone = false;
  return (call, ...args) => {
    if (isDone || !fits(...args)) return call();
    isDone = true;
    return act(call, ...args);
  };
};

/**
 * Fails as the system does.
 *
 * @param {string} code - The code of the error.
 * @returns {() => never} A function that always throws.
 */
export const failing = (code) => () => {
  throw Object.assign(new Error(code), { code });
};

/**
 * Runs several programs at the same time.
 *
 * @param {object[]} jobs - What each program does, as `records-worker.mjs` reads it.
 * @returns {Promise<object[]>} The answer of each program.
 */
export const together = async (jobs) => {
  const programs = jobs.map((job) => programFor(job));
  await Promise.all(programs.map(({ ready }) => ready));
  for (const { go } of programs) go();
  return Promise.all(programs.map(({ answer }) => answer));
};

// Starts a program that reports when it is ready, waits for a sign, and then prints its answer.
const programFor = (job) => {
  const program = spawn(process.execPath, [WORKER, JSON.stringify(job)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const [ready, answer] = [Promise.withResolvers(), Promise.withResolvers()];
  let text = '';
  program.stdout.setEncoding('utf8').on('data', (part) => {
    text += part;
    if (text.includes('\n')) ready.resolve();
  });
  program.on('close', (code) => {
    if (code === 0) {
      answer.resolve(JSON.parse(text.slice(text.indexOf('\n') + 1)));
      return;
    }
    const failed = new Error(`a program of the test ended with ${code}`);
    ready.reject(failed);
    answer.reject(failed);
  });
  return { ready: ready.promise, answer: answer.promise, go: () => program.stdin.end('.') };
};
