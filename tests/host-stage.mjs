// SPDX-License-Identifier: Apache-2.0
/** @file Builds an installation as Claude Code starts it, with the stand-in agy, and plays its servers. The question that the host asks before a call of `approve` is taken as answered. */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { openJournal, taskKeysIn } from '../plugins/agy/scripts/lib/journal.mjs';
import { situationAt } from '../plugins/agy/scripts/lib/server-start.mjs';
import { openState } from '../plugins/agy/scripts/lib/state-root.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { USER } from './instance-stage.mjs';
import { asked, callerAt } from './operations-stage.mjs';
import { signInAt } from './run-stage.mjs';
import { installationAt } from './start-stage.mjs';

/**
 * Builds the installation.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {object} [options] - What differs: the parts of `installationAt`, the `surface` as Claude Code names it, and the `language` of the user.
 * @returns {object} The place with its first server: `call` carries out an operation, `start` submits a request, `over` waits for the end of a task. `server` starts another server with an empty memory, `state` opens the state, and `recordsOf` and `kinds` read the records from outside.
 */
export const hosted = (t, { surface = 'cli', language = 'en_US.UTF-8', ...options } = {}) => {
  const place = installationAt(t, options);
  const data = join(place.base, 'agy-test');
  mkdirSync(data, { mode: 0o700 });
  const token = signInAt(data);
  Object.assign(place.env, { CLAUDE_PLUGIN_DATA: data, CLAUDE_PROJECT_DIR: place.project, CLAUDE_CODE_ENTRYPOINT: surface, LANG: language, PATH: `${dirname(place.program)}:${place.env.PATH}` });
  const system = { platform: process.platform, arch: process.arch };
  // WHY: the machine of the test need not have the tool that confines a program, and the stand-in runs without one.
  const situation = { ...situationAt({ args: ['--host', 'claude'], env: place.env, pluginRoot: PLUGIN_ROOT, user: USER, system, execArgv: ['--disable-sigusr1'] }), confinement: { ok: true, provider: 'none', limits: [] } };
  const caller = callerAt(place);
  const server = (port = {}) => caller.open({ situation, ...port });
  const call = server();
  const state = () => openState(situation.binding.instance, { workspaces: situation.workspaces, create: false }).state;
  const recordsOf = () => { const opened = state(); return opened === undefined ? [] : taskKeysIn(opened).flatMap((key) => openJournal(opened, key).look().records); };
  return {
    ...place,
    data,
    token,
    said: caller.said,
    server,
    call,
    start: (fields) => call('start', { request: asked(fields) }),
    over: (task) => call('wait', { task, seconds: 60 }),
    state,
    recordsOf,
    kinds: () => recordsOf().map(({ kind }) => kind).filter((kind) => !kind.startsWith('object_')),
  };
};
