// SPDX-License-Identifier: Apache-2.0
/** @file Runs the announced commands of an attempt, each once and in their order, in a second copy of what agy could read. */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createExecutor } from './executor.mjs';
import { onDisk } from './private-folder.mjs';
import { copyAgain } from './project-view.mjs';
import { redact } from './redact.mjs';
import { addObject, areaFolder, sealObject } from './task-objects.mjs';

const MIB = 1024 * 1024;
const SECOND = 1000;

/** How long all commands of an attempt may take together, in seconds. */
export const BATCH_SECONDS = 600;

// What the commands may add to their copy, as far as the space of the installation is concerned.
const ROOM = Object.freeze({ bytes: 16 * MIB, entries: 500 });
const OUTPUT_BYTES = MIB;
const MOST_KEPT = 16 * 1024;
const ASK_MS = 250;

/**
 * What became of one command: the report of the executor, with the masked end of each output.
 *
 * @typedef {{command: string} & (import('./executor.mjs').NotStarted | import('./executor.mjs').Ran)} CommandResult
 */

const notStarted = (commands, { code, reason }) => commands.map((command) => ({ command, started: false, code, reason }));

const kept = ({ text, cut }, home) => {
  const masked = redact(text, home).text;
  return { text: masked.slice(-MOST_KEPT).toWellFormed(), cut: cut || masked.length > MOST_KEPT };
};

const makeFolders = (folders) => onDisk(() => {
  for (const folder of folders) mkdirSync(folder, { mode: 0o700 });
  return { ok: true };
});

const runInOrder = async (commands, { executor, copy, scratch, checks, home, ask, seconds }) => {
  const end = performance.now() + seconds * SECOND;
  const stopper = new AbortController();
  const look = () => ask() === 'go' || stopper.abort();
  const runOne = async (command, checkFolder, timeoutMs) => {
    const release = executor.release({ command: '/bin/sh', args: ['-c', command], copy, scratch, checkFolder, timeoutMs, maxOutputBytes: OUTPUT_BYTES });
    const report = await executor.run(release, { signal: stopper.signal });
    return { command, ...report, ...(report.started ? { stdout: kept(report.stdout, home), stderr: kept(report.stderr, home) } : {}) };
  };
  const results = [];
  look();
  const watch = setInterval(look, ASK_MS);
  try {
    for (const [index, command] of commands.entries()) {
      const left = Math.floor(end - performance.now());
      results.push(left > 0 ? await runOne(command, checks[index], left) : notStarted([command], { code: 'timeout', reason: 'the earlier commands used up the time' })[0]);
    }
  } finally {
    clearInterval(watch);
  }
  return results;
};

/**
 * Runs the commands of a sealed form after agy has given its answer.
 *
 * WHY: a command can change files, and neither the project nor what agy was shown may change with it.
 * So the commands share a copy of their own, and it is built only from files that still are what agy
 * was given.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {{from: string, manifest: import('./project-view.mjs').ViewManifest} | null} shown - The copy that agy read, with what was put into it; null when agy gave no finished answer.
 * @param {object} port - What surrounds the commands.
 * @param {import('./state-root.mjs').OpenState} port.state - The open state.
 * @param {import('./journal.mjs').Journal} port.journal - The journal of the task.
 * @param {import('./instance.mjs').Instance['commandTools']} port.tools - The tools that the installation declares.
 * @param {string} port.home - The stored home folder of the user, which no command can read.
 * @param {() => 'go' | 'cancel' | 'lost'} port.ask - Tells whether the attempt may go on.
 * @param {() => number} port.now - The clock in milliseconds.
 * @param {Parameters<typeof createExecutor>[1]} [port.confinement] - The confinement of the commands with its self-check; the one of the system by default.
 * @param {number} [port.seconds] - How long all commands may take together.
 * @returns {Promise<CommandResult[]>} One result for each command, in their order.
 */
export const runBatch = async ({ commands, task }, shown, { state, journal, tools, home, ask, now, confinement, seconds = BATCH_SECONDS }) => {
  if (commands.length === 0) return [];
  if (shown === null) return notStarted(commands, { code: 'no_answer', reason: 'agy gave no finished answer' });
  const { from, manifest } = shown;
  const bytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
  const folder = addObject(state, journal, { area: 'work', class: 'copy', shape: 'tree', path: `commands-${task.attempt}`, bytes: ROOM.bytes + bytes, entries: ROOM.entries + 2 * manifest.files.length }, { now });
  if (!folder.ok) return notStarted(commands, folder);

  const [copy, scratch] = ['project', 'home'].map((name) => join(folder.path, name));
  const checks = commands.map((_, index) => join(folder.path, `check-${index + 1}`));
  const made = makeFolders([copy, scratch, ...checks]);
  const ready = made.ok ? await copyAgain(from, manifest, copy) : made;
  const executor = createExecutor({ home, dataRoot: dirname(state.folder), stateFolder: state.folder, workFolder: areaFolder(state, task.key, 'work'), ...tools }, confinement);
  const results = ready.ok ? await runInOrder(commands, { executor, copy, scratch, checks, home, ask, seconds }) : notStarted(commands, ready);
  // WHY: a folder in which something may still write has no final content, so it stays open.
  if (results.every(({ started, writers }) => !started || writers === 'stopped')) sealObject(state, journal, folder.object, { now });
  return results;
};
