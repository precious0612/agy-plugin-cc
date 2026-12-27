// SPDX-License-Identifier: Apache-2.0
/** @file Builds synthetic hosts, plugin copies and instance files in a temporary folder, for the tests of the instance binding. */

import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostInstance } from '../plugins/agy/scripts/lib/instance.mjs';
import { openInstanceFile } from '../plugins/agy/scripts/lib/instance-file.mjs';
import { openState } from '../plugins/agy/scripts/lib/state-root.mjs';
import { ALL_RIGHTS } from './authorization-stage.mjs';
import { makeTempDir } from './helpers.mjs';

/** The user who runs the tests, which plays the component. */
export const USER = process.getuid?.() ?? 1000;

/**
 * Lets every path look as if the administrator owned it.
 *
 * WHY: a test cannot create a file of another user, so only the answer of the system about the owner is replaced.
 *
 * @param {string} path - The path.
 * @returns {import('node:fs').Stats} Its description with the owner 0 and without write access for others.
 */
export const asRoot = (path) => {
  const stats = lstatSync(path);
  return Object.assign(stats, { uid: 0, mode: stats.mode & ~0o022 });
};

/**
 * Builds a temporary place with functions that create hosts and open their state.
 *
 * @param {import('node:test').TestContext} t - The test, which removes the place at its end.
 * @param {string} [name] - The name of the folder in which everything lies.
 * @returns {object} The place and its functions.
 */
export const stageOf = (t, name = 'stage') => {
  const base = join(makeTempDir(t), name);
  mkdirSync(base, { mode: 0o700 });
  // One host with its own plugins folder, the copy of the plugin in it, and the data folder that the host creates.
  const host = (home) => {
    const plugins = join(base, home, 'plugins');
    const entry = { base, dataRoot: join(plugins, 'data', 'agy-agy-plugins'), pluginRoot: join(plugins, 'cache', 'agy-plugins', 'agy', '1.0.0'), user: USER, limits: ALL_RIGHTS };
    for (const folder of [entry.dataRoot, entry.pluginRoot]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    return entry;
  };
  const open = (entry, options = {}) => {
    const bound = hostInstance(entry);
    return bound.ok ? openState(bound.instance, { workspaces: [], create: true, user: USER, ...options }) : bound;
  };
  const openFile = (content, { folder = base, ownedByRoot = false, create = true } = {}) => {
    const path = join(folder, 'instance.json');
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
    const file = openInstanceFile(path, { user: USER, ...(ownedByRoot ? { statsOf: asRoot } : {}) });
    return file.ok ? { ...openState(file.instance, { workspaces: [], create, user: USER }), instance: file.instance } : file;
  };
  return { base, host, open, openFile };
};
