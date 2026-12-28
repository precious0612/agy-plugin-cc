// SPDX-License-Identifier: Apache-2.0
/** @file Lets an attempt end in each way that there is, and reads from outside what its task left behind. */

import assert from 'node:assert/strict';
import process from 'node:process';
import { openJournal, taskKeysIn } from '../plugins/agy/scripts/lib/journal.mjs';
import { openState } from '../plugins/agy/scripts/lib/state-root.mjs';
import { areaFolder, objectPlace } from '../plugins/agy/scripts/lib/task-places.mjs';
import { alive, waitFor } from './helpers.mjs';
import { replying, served } from './operations-stage.mjs';
import { answering } from './run-stage.mjs';
import { situationOf } from './start-stage.mjs';

/** The files of the project in all endings. */
export const FILES = Object.freeze({ 'src/a.txt': 'approved\n', 'run.sh': 'echo ran\n' });

/** The right to read the whole project. */
export const READ = Object.freeze({ rights: { read: ['./'] } });

/** An installation that allows announced commands. */
export const WITH_COMMANDS = Object.freeze({ files: FILES, instance: { limits: { read: ['./'], commands: true } }, standing: { commands: true } });

/** Code with which the stand-in writes a log. */
export const LOGGING = String.raw`writeFileSync(after('--log-file'), 'I1 started\n');`;

/** A stand-in that confirms the text and then waits until somebody stops it, or until the program that started it is gone. */
export const WAITING = answering("first(); process.stdin.once('data', () => emit({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } })); const starter = process.ppid; setInterval(() => { if (process.ppid !== starter) process.exit(0); }, 50);");

/** Code that holds the stand-in until the test writes the file `go` beside the notes of its calls. */
export const WHEN_ALLOWED = "const { existsSync } = await import('node:fs'); while (!existsSync(process.env.FAKE_AGY_RECORD + '/go')) await new Promise((next) => setTimeout(next, 20));";

/**
 * Opens the state of an installation as its next program would.
 *
 * @param {object} place - The place, as `served` gives it.
 * @returns {import('../plugins/agy/scripts/lib/state-root.mjs').OpenState} The state.
 */
export const openedAt = (place) => openState(situationOf(place).binding.instance, { workspaces: place.workspaces, create: false }).state;

/**
 * Reads every task of an installation with its records and its objects.
 *
 * @param {object} place - The place, as `served` gives it.
 * @returns {{key: string, records: object[], objects: object[], folders: string[]}[]} The tasks; each object with its `place`, and the two folders of each task.
 */
export const tasksAt = (place) => {
  const state = openedAt(place);
  return taskKeysIn(state).map((key) => {
    const { records, view } = openJournal(state, key).look();
    return { key, records, objects: view.objects.map((entry) => ({ ...entry, place: objectPlace(state, key, entry) })), folders: ['state', 'work'].map((area) => areaFolder(state, key, area)) };
  });
};

/**
 * Starts a task and waits until agy has confirmed its text.
 *
 * @param {object} place - The place.
 * @param {object} fields - The fields of the request.
 * @returns {Promise<object>} The task.
 */
export const startedAndHeard = async (place, fields) => {
  const { task } = await place.submit(fields);
  await waitFor(() => tasksAt(place).some(({ records }) => records.some(({ kind }) => kind === 'received')));
  return task;
};

/** Each way in which an attempt can end, by the state that its report names then: the installation, and what happens there. */
export const ENDINGS = Object.freeze({
  completed: [{ ...WITH_COMMANDS, script: replying("'done'", LOGGING) }, async (place) => place.through({ rights: { read: ['./'], commands: true }, commands: ['sh run.sh; echo more > made'], context: 'c' })],
  failed: [{ files: FILES, script: answering("first(); console.error('Error: dial tcp: no such host'); process.stdin.resume(); setTimeout(() => process.exit(1), 50);") }, async (place) => place.through(READ)],
  stopped: [{ files: FILES, script: answering("first(); process.stdin.resume(); emit({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' } }); setInterval(() => {}, 1000);") }, async (place) => place.through(READ)],
  refused: [{ files: FILES, extra: { FAKE_AGY_VERSION: 'none' } }, async (place) => place.through(READ)],
  cancelled: [{ files: FILES, script: WAITING }, async (place) => {
    const task = await startedAndHeard(place, READ);
    await place.call('cancel', { task });
    return place.call('wait', { task, seconds: 60 });
  }],
  // The program that watches the run is killed, as when the computer runs out of memory.
  unknown: [{ files: FILES, script: WAITING }, async (place) => {
    const task = await startedAndHeard(place, READ);
    const [{ records }] = tasksAt(place);
    const pids = ['begun', 'spawned'].map((kind) => records.find((record) => record.kind === kind).pid);
    process.kill(pids[0], 'SIGKILL');
    await waitFor(() => pids.every((pid) => !alive(pid)));
    return place.call('status', { task });
  }],
});

/**
 * Lets an attempt end in one way.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {string} name - The way, as `ENDINGS` names it.
 * @returns {Promise<{place: object, report: object}>} The installation and the report.
 */
export const ended = async (t, name) => {
  const [options, act] = ENDINGS[name];
  const place = served(t, options);
  const report = await act(place);
  assert.equal(report.state, name, `${report.code}: ${report.reason}`);
  return { place, report };
};
