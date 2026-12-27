// SPDX-License-Identifier: Apache-2.0
/** @file Lays out the folders in which agy keeps its own data: one with the sign-in of this plugin, and one for each conversation. They belong to agy, so the release of a task does not touch them. */

import { lstatSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onDisk, privateFolder } from './private-folder.mjs';
import { refuse } from './refusal.mjs';

const OWN = 'antigravity-cli';
const TOKEN = 'antigravity-oauth-token-unified';

// What agy needs to write during a run, as observed with version 1.6.4. Everything else in its folder stays closed, because rules, grants and extensions lie there.
const WORK = Object.freeze(['brain', 'cache', 'conversations', 'crashes', 'implicit', 'media_cas']);

// WHY: agy creates its project and its built-in parts at a first start. It does that before any text of a task or a file of the user is there.
const SETUP = Object.freeze(['config', `${OWN}/builtin`]);

const FIXED = Object.freeze({
  'config/hooks.json': '{}\n',
  'config/mcp_config.json': '{"mcpServers":{}}\n',
  [`${OWN}/settings.json`]: '{}\n',
});

/**
 * Names the folder of agy to which the user signs in once.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @returns {string} The folder, which need not exist.
 */
export const signInFolder = (state) => join(dirname(state.folder), 'agy', 'sign-in');

/**
 * Tells whether somebody signed in to the folder of this plugin. Whether the sign-in still holds shows only at a start.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @returns {boolean} True for a file of its own in the place of the sign-in; a link there counts as none.
 */
export const isSignedIn = (state) => lstatSync(join(signInFolder(state), OWN, TOKEN), { throwIfNoEntry: false })?.isFile() === true;

/** The refusal of a start without a sign-in. */
export const notSignedIn = () => refuse('sign_in_needed', 'agy is not signed in for this plugin.');

// WHY: a copy of the sign-in would live on after the user signs out, so there is only ever a link to it.
const linkTo = (target, path) => {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found?.isSymbolicLink() && readlinkSync(path) === target) return;
  if (found) unlinkSync(path);
  symlinkSync(target, path);
};

/**
 * The folder of agy for one conversation.
 *
 * @typedef {object} AgyHome
 * @property {string} folder - The folder.
 * @property {string} signIn - The file with the sign-in, which lies outside of it.
 * @property {string[]} work - The folders in it that agy writes during a run.
 * @property {string[]} setup - The folders that agy also writes while it prepares, before it gets any text.
 */

/**
 * Prepares the folder of agy for a run.
 *
 * Each conversation has a folder of its own, so a run can read neither the conversations nor the
 * instructions of another one. What the plugin itself puts there is written anew before each run.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {string} key - The key of the task to which the conversation belongs.
 * @param {{name: string, text: string}} agent - The agent file of the run.
 * @returns {{ok: true, home: AgyHome} | import('./refusal.mjs').Refusal} The folder, or the refusal.
 */
export const openHome = (state, key, agent) => onDisk(() => {
  if (!isSignedIn(state)) return notSignedIn();
  const signIn = join(signInFolder(state), OWN, TOKEN);
  const root = join(dirname(state.folder), 'agy');
  const folder = [root, join(root, 'tasks'), join(root, 'tasks', key)].map((path) => privateFolder(path)).at(-1);
  const within = (names) => names.map((name) => privateFolder(join(folder, name)));
  privateFolder(join(folder, OWN));
  const [work, setup] = [within(WORK.map((name) => `${OWN}/${name}`)), within(SETUP)];
  within(['config/agents']);
  const files = { ...FIXED, [`config/agents/${agent.name}.md`]: agent.text };
  for (const [name, content] of Object.entries(files)) {
    // SAFETY: agy could write here before its last run got its text, so whatever lies in the place goes first, a link to another file included.
    rmSync(join(folder, name), { recursive: true, force: true });
    writeFileSync(join(folder, name), content, { mode: 0o600, flag: 'wx' });
  }
  linkTo(signIn, join(folder, OWN, TOKEN));
  return { ok: true, home: { folder, signIn, work, setup } };
});
