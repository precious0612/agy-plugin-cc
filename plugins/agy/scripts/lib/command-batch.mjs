// SPDX-License-Identifier: Apache-2.0
/** @file Runs the announced commands of an attempt, each once and in their order, in a second copy of what agy could read, and keeps what became of them. */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createExecutor } from './executor.mjs';
import { onDisk } from './private-folder.mjs';
import { copyAgain } from './project-view.mjs';
import { redact } from './redact.mjs';
import { addObject, sealContent, sealObject } from './task-objects.mjs';
import { areaFolder, batchOf, resultsOf } from './task-places.mjs';
import { emptyCopy } from './view-copy.mjs';

const MIB = 1024 * 1024;
const SECOND = 1000;

/** How long all commands of an attempt may take together, in seconds. */
export const BATCH_SECONDS = 600;

const RESULTS_ROOM = Object.freeze({ bytes: MIB, entries: 1 });
// What the commands may add to their copy, as far as the space of the installation is concerned.
const ROOM = Object.freeze({ bytes: 16 * MIB, entries: 500 });
const OUTPUT_BYTES = MIB;
// WHY: a result holds the answer of agy and the outputs of all commands in one message, and hosts cut a message that is too long.
const MOST_KEPT = 4 * 1024;
const ASK_MS = 250;

/**
 * What became of one command: the report of the executor, with the masked end of each output.
 *
 * @typedef {{command: string} & (import('./executor.mjs').NotStarted | import('./executor.mjs').Ran)} CommandResult
 */

/**
 * Tells whether every program of some commands is known to have ended.
 *
 * @param {readonly CommandResult[]} results - What became of the commands.
 * @returns {boolean} True also when none was started.
 */
export const haveEnded = (results) => results.every(({ started, writers }) => !started || writers === 'stopped');

const notStarted = (commands, { code, reason }) => commands.map((command) => ({ command, started: false, code, reason }));

const kept = ({ text, cut }) => {
  // The output is cut only after it was masked, so no half of a secret can stay at the edge.
  const masked = redact(text, null);
  return { text: masked.slice(-MOST_KEPT).toWellFormed(), cut: cut || masked.length > MOST_KEPT };
};

const makeFolders = (folders) => onDisk(() => {
  for (const folder of folders) mkdirSync(folder, { mode: 0o700 });
  return { ok: true };
});

const runInOrder = async (commands, { executor, copy, scratch, checks, ask, seconds }) => {
  const end = performance.now() + seconds * SECOND;
  const stopper = new AbortController();
  const look = () => ask() === 'go' || stopper.abort();
  const runOne = async (command, checkFolder) => {
    const timeoutMs = Math.floor(end - performance.now());
    if (timeoutMs < 1) return notStarted([command], { code: 'timeout', reason: 'the earlier commands used up the time' })[0];
    look();
    const release = executor.release({ command: '/bin/sh', args: ['-c', command], copy, scratch, checkFolder, timeoutMs, maxOutputBytes: OUTPUT_BYTES });
    const report = await executor.run(release, { signal: stopper.signal });
    return { command, ...report, ...(report.started ? { stdout: kept(report.stdout), stderr: kept(report.stderr) } : {}) };
  };
  const results = [];
  const watch = setInterval(look, ASK_MS);
  try {
    for (const [index, command] of commands.entries()) results.push(await runOne(command, checks[index]));
  } finally {
    clearInterval(watch);
  }
  return results;
};

const runInCopy = async ({ commands, task }, { from, files, refusal }, { state, journal, tools, home, agentHasEnded, ask, now, confinement, seconds = BATCH_SECONDS }) => {
  if (refusal) return notStarted(commands, refusal);
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const folder = addObject(state, journal, { ...batchOf(task.attempt), bytes: ROOM.bytes + bytes, entries: ROOM.entries + 2 * files.length }, { now });
  if (!folder.ok) return notStarted(commands, folder);
  const [copy, scratch] = ['project', 'home'].map((name) => join(folder.path, name));
  const checks = commands.map((_, index) => join(folder.path, `check-${index + 1}`));
  const made = makeFolders([copy, scratch, ...checks]);
  const ready = made.ok ? await copyAgain(from, files, copy) : made;
  const executor = createExecutor({ home, dataRoot: dirname(state.folder), stateFolder: state.folder, workFolder: areaFolder(state, task.key, 'work'), ...tools }, confinement);
  const results = ready.ok ? await runInOrder(commands, { executor, copy, scratch, checks, ask, seconds }) : notStarted(commands, ready);
  // WHY: a folder in which something may still write has no final content, so it stays open.
  if (haveEnded(results)) {
    if (agentHasEnded) emptyCopy(copy, files);
    sealObject(state, journal, folder.object, { now });
  }
  return results;
};

/**
 * Runs the commands of a sealed form after agy has given its answer.
 *
 * WHY: a command can change files, and neither the project nor what agy was shown may change with it.
 * So the commands share a copy of their own, and it is built only from files that still are what agy
 * was given, or what the sealed changes of the task name. Once all programs of the attempt have
 * ended, these files go again; whatever a command added or changed stays.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form, with at least one command.
 * @param {{from: string, files: (import('./changeset.mjs').FileState & {path: string})[], refusal: import('./refusal.mjs').Refusal | null, answer: string}} shown - The copy in which agy worked, with the files that it must hold, or why nobody can tell what it holds; and the object of the answer, without which the results mean nothing.
 * @param {object} port - What surrounds the commands.
 * @param {import('./state-root.mjs').OpenState} port.state - The open state.
 * @param {import('./journal.mjs').Journal} port.journal - The journal of the task.
 * @param {import('./instance.mjs').Instance['commandTools']} port.tools - The tools that the installation declares.
 * @param {string} port.home - The stored home folder of the user, which no command can read.
 * @param {boolean} port.agentHasEnded - Whether every program of agy is known to have ended.
 * @param {() => 'go' | 'cancel' | 'lost'} port.ask - Tells whether the attempt may go on.
 * @param {() => number} port.now - The clock in milliseconds.
 * @param {Parameters<typeof createExecutor>[1]} [port.confinement] - The confinement of the commands with its self-check; the one of the system by default.
 * @param {number} [port.seconds] - How long all commands may take together.
 * @returns {Promise<CommandResult[] | null>} One result for each command, in their order, which the records of the task hold as well; null when there was no room to keep them, and then none started.
 */
export const runBatch = async (form, shown, port) => {
  const { state, journal, now } = port;
  // WHY: without a place for the results nobody could say later what the commands did.
  const file = addObject(state, journal, { ...resultsOf(form.task.attempt), ...RESULTS_ROOM, needs: [shown.answer] }, { now });
  if (!file.ok) return null;
  const results = await runInCopy(form, shown, port);
  sealContent(state, journal, file, results, { now });
  return results;
};
