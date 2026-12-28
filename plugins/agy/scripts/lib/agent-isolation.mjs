// SPDX-License-Identifier: Apache-2.0
/** @file Gives the only launchers with which agy starts, and gives them only after the confinement was proven for exactly this run. */

import { rmSync } from 'node:fs';
import { confine } from './confine.mjs';
import { checkConfinement } from './confine-check.mjs';
import { agyRules } from './confine-rules.mjs';
import { startConfined } from './confine-start.mjs';

/**
 * Starts a program in the isolation, as the leader of its own process group, with a complete
 * environment and three standard entries. It throws when the program cannot be confined any more.
 *
 * @typedef {(command: string, args: string[], options: {cwd: string, env: Record<string, string>, stdio: string[]}) => import('node:child_process').ChildProcess} Launcher
 */

/**
 * The isolation of one run.
 *
 * @typedef {{ok: true, provider: string, limits: string[], setup: Launcher, run: Launcher} | import('./confine.mjs').ConfinementRefusal} Isolation
 */

/**
 * The places of one run.
 *
 * @typedef {object} RunPlaces
 * @property {string} program - The program of agy.
 * @property {import('./agent-run.mjs').RunFolders} folders - The folders of the run.
 * @property {string | null} [copy] - The copy of the project for a task that may change it, or null.
 * @property {import('./agy-home.mjs').AgyHome} home - The folder of agy.
 * @property {string} stateFolder - The folder of the control records.
 * @property {string[]} reserved - The folders that no grant may contain: the home folder of the user and the data folder.
 */

/**
 * Proves the confinement for one run and gives its launchers.
 *
 * The launcher `setup` also opens what agy writes before it gets any text. The check runs under these
 * wider rules, and what holds for them holds for the narrower ones of the run as well.
 *
 * @param {RunPlaces} places - The places of the run.
 * @returns {Promise<Isolation>} The launchers, or the refusal, after which nothing may start.
 */
export const isolate = async ({ program, folders, copy = null, home, stateFolder, reserved }) => {
  const rulesWith = (write) => agyRules({ program, view: folders.files, work: folders.out, stateFolder, backend: { read: [folders.settings, home.folder, home.signIn], write: [...write, ...(copy === null ? [] : [copy])], keep: [] } });
  const [setup, run] = [rulesWith([...home.work, ...home.setup]), rulesWith(home.work)];
  const provider = (rules, line) => confine(rules, line, reserved);
  const proof = await checkConfinement(provider, setup, folders.check);
  rmSync(folders.check, { recursive: true, force: true });
  if (!proof.ok) return proof;
  const launcher = (rules) => (command, args, { cwd, env, stdio }) => {
    const line = provider(rules, { command, args, cwd, env });
    if (!line.ok) throw new Error(line.reason);
    return startConfined(line, stdio).child;
  };
  return { ok: true, provider: proof.provider, limits: proof.limits, setup: launcher(setup), run: launcher(run) };
};
