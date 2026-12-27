// SPDX-License-Identifier: Apache-2.0
/** @file Builds an installation from an instance file with a prepared and announced task, and starts it through the real start point with the stand-in agy. */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { authorize } from '../plugins/agy/scripts/lib/authorize.mjs';
import { spawnSupervisor, startJob } from '../plugins/agy/scripts/lib/job-start.mjs';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { situationAt } from '../plugins/agy/scripts/lib/server-start.mjs';
import { openState } from '../plugins/agy/scripts/lib/state-root.mjs';
import { seal } from '../plugins/agy/scripts/lib/submission.mjs';
import { areaFolder } from '../plugins/agy/scripts/lib/task-objects.mjs';
import { CHANNELS, circumstances, requestOf } from './authorization-stage.mjs';
import { PLUGIN_ROOT, waitFor } from './helpers.mjs';
import { USER } from './instance-stage.mjs';
import { FAST, placeOf } from './run-stage.mjs';

const ENTRY = fileURLToPath(new URL('stand-in-supervisor.mjs', import.meta.url));

/**
 * Finds the installation of a place again, as each program of the component does.
 *
 * @param {object} place - The place.
 * @returns {object} The situation.
 */
export const situationOf = (place) => situationAt({ args: ['--instance', place.file], env: {}, pluginRoot: PLUGIN_ROOT, user: USER, system: { platform: process.platform, arch: process.arch } });

/**
 * Prepares an installation with one task that is announced and could start.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {object} [options] - What differs: the parts of `placeOf`, the `text`, further `fields` of the request, `instance` fields of the file, the `files` of a project that the installation serves, by their paths, whether the task is `announced`, and the clock `now` of the server.
 * @returns {object} The place with the state, the journal, the form and the functions of the test.
 */
export const installed = (t, { text = 'Say hello.', fields = {}, instance = {}, files = null, announced = true, now = Date.now, ...options } = {}) => {
  const run = placeOf(t, options);
  const [file, project] = ['instance.json', 'project'].map((name) => join(run.base, name));
  for (const [path, content] of Object.entries(files ?? {})) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  const workspaces = files === null ? [] : [project];
  const declare = (changed = {}) => writeFileSync(file, JSON.stringify({ version: 1, instance: 'build', caller: 'ci', dataRoot: run.data, agyPath: run.program, workspaces, limits: { read: ['./'] }, ...instance, ...changed }), { mode: 0o600 });
  declare();
  const place = { ...run, file, project, declare, text };
  const situation = situationOf(place);
  const { state } = openState(situation.binding.instance, { workspaces, create: true });
  const formOf = (more = {}) => {
    const request = requestOf({ text, ...fields, ...more });
    return seal({ instance: state.instance, caller: 'ci', workspace: workspaces[0] ?? '' }, request, authorize(request, circumstances()));
  };
  const form = formOf();
  const journal = openJournal(state, form.task.key);
  const prepare = (one) => {
    journal.append(() => ({ record: { kind: 'prepared', at: now(), sealed: one } }));
    if (announced) journal.append(() => ({ record: { kind: 'notice', form: one.digest, action: 'run', channel: 'lasting', at: now(), evidence: {} } }));
  };
  prepare(form);
  const env = { ...run.env, STAND_IN_BOUNDS: JSON.stringify(FAST) };
  const records = () => openJournal(state, form.task.key).look().records ?? [];
  const kinds = () => records().map(({ kind }) => kind).filter((kind) => !kind.startsWith('object_'));
  const endedOf = (attempt = 1) => records().find((record) => record.kind === 'ended' && record.attempt === attempt);
  const folderOf = (area) => areaFolder(state, form.task.key, area);
  const answer = () => JSON.parse(readFileSync(join(folderOf('state'), 'answer-1.json'), 'utf8'));
  // Starts the task, waits for its end and gives the last record.
  const finish = async (more, port) => {
    const started = await start(more, port);
    if (!started.ok) throw new Error(`the start of the test was refused: ${started.code}, ${started.reason}`);
    return waitFor(endedOf);
  };
  const supervisor = (grant, given = {}) => spawnSupervisor(grant, { env, ...given, entry: ENTRY });
  const start = (more = {}, port = {}) => startJob({ situation, state, journal, form, text, ...more }, { env, now, channels: CHANNELS, spawn: supervisor, ...port });
  return { ...place, env, situation, state, journal, form, formOf, prepare, records, kinds, endedOf, folderOf, answer, finish, start, supervisor };
};
