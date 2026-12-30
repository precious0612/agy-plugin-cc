// SPDX-License-Identifier: Apache-2.0
/** @file Collects the readiness facts of one companion call and applies the launch gate before any write that starts a job. */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve as resolvePath, sep } from 'node:path';
import process from 'node:process';
import { DELEGATION_MARKER } from './agy-env.mjs';
import { cachedInstallation, resolve } from './agy-install.mjs';
import { invokedCompanion, PLUGIN_ROOT } from './assets.mjs';
import { envPolicies, probeBind, probeRoot, sandboxSignals } from './context.mjs';
import { readHostSettings } from './host-settings.mjs';
import { beforeFirstGlob } from './readiness-gate.mjs';
import { launchGate } from './readiness.mjs';
import { checkRootAcl } from './state-defaults.mjs';
import { checkStateRootArgument, openRoot } from './state.mjs';
import { workspaceKey } from './workspace.mjs';

/**
 * The verdict of the launch gate for one call, and the state root that it opened.
 *
 * @typedef {object} GateResult
 * @property {import('./readiness.mjs').LaunchVerdict} verdict - The verdict: `ok` with the placement, or the typed refusal.
 * @property {string | null} root - The opened state root, or null when the gate refused before it opened the root.
 */

const resolvedPath = (path) => {
  try {
    return { path, realPath: realpathSync(path) };
  } catch {
    return { path, realPath: null };
  }
};

const SEPARATORS = process.platform === 'win32' ? /[\\/]+/ : /\/+/;

const companionPlaces = (script) => {
  try {
    const { root } = parse(script);
    let parent = realpathSync.native(root);
    const places = [parent];
    let pending = script.slice(root.length).split(SEPARATORS);
    let links = 0;
    while (pending.length > 0) {
      const name = pending.shift();
      if (name === '') continue;
      const place = join(parent, name);
      const stats = lstatSync(place);
      places.push(place);
      if (stats.isSymbolicLink()) {
        // WHY: a link can change during inspection, so bound the walk even if the script resolved earlier.
        if (++links > 64) return null;
        const target = readlinkSync(place);
        const { root: targetRoot } = parse(target);
        if (targetRoot) {
          if (!isAbsolute(target)) return null;
          parent = realpathSync.native(resolvePath(parent, targetRoot));
          places.push(parent);
        }
        // WHY: a target can name another link before a "..", so keep its components in order.
        pending = [...target.slice(targetRoot.length).split(SEPARATORS), ...pending];
      } else if (pending.length === 0) {
        return stats.isFile() && realpathSync.native(place) === realpathSync.native(script) ? places : null;
      } else {
        if (!stats.isDirectory()) return null;
        parent = realpathSync.native(place);
      }
    }
  } catch {
    return null;
  }
  return null;
};

/**
 * Lists the working folder, the temporary folder and the folders that the host settings name, each with its real path.
 *
 * @param {string} cwd - The working folder of the call.
 * @param {import('./host-settings.mjs').HostSettingsView} settings - The host settings.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @returns {{workingFolder: object, tmpdir: object | null, realPaths: Record<string, string | null>}} The folder facts.
 */
export const folderFacts = (cwd, settings, env) => {
  const listed = [...settings.additionalDirectories, ...settings.allowWrite, ...settings.editAllowPaths].map((value) => value.value);
  const temp = env.TMPDIR ?? tmpdir();
  return {
    workingFolder: resolvedPath(cwd),
    tmpdir: temp ? resolvedPath(temp) : null,
    realPaths: Object.fromEntries(listed.map((folder) => [folder, resolvedPath(beforeFirstGlob(folder, sep) || folder).realPath])),
  };
};

/**
 * Collects the host, folder and agy facts that the launch gate needs before any probe or write.
 *
 * @param {string} stateRoot - The checked `--state-root` value.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {{cwd?: string, platform?: string, now?: Date, hookLaunch?: boolean, settingsOptions?: object}} [options] - The working folder, the platform, the time, whether a hook entry starts the call and the options of the settings reader.
 * @returns {import('./readiness.mjs').ReadinessFacts} The facts without the probes.
 */
export const baseFacts = (stateRoot, env, { cwd = process.cwd(), platform = process.platform, now = new Date(), hookLaunch = false, settingsOptions = {} } = {}) => {
  const workspace = workspaceKey(cwd);
  const settings = readHostSettings(stateRoot, env.CLAUDE_CONFIG_DIR ?? null, workspace.root, platform, { home: env.HOME ?? null, ...settingsOptions });
  const dataFolder = dirname(stateRoot);
  const companion = invokedCompanion();
  return {
    platform,
    nodeVersion: process.versions.node,
    now: now.toISOString(),
    delegated: Boolean(env[DELEGATION_MARKER]),
    signals: sandboxSignals(env),
    rootProbe: null,
    bindProbe: null,
    hookLaunch,
    settings,
    envPolicies: envPolicies(env),
    dataFolder,
    stateRoot,
    companion,
    pluginFolder: { path: dirname(dirname(companion)), realPath: PLUGIN_ROOT, places: companionPlaces(companion) },
    folders: folderFacts(cwd, settings, env),
    candidates: resolve(env, platform),
  };
};

const openedRoot = (stateRoot) => {
  try {
    const opened = openRoot(stateRoot, { create: true });
    if (!opened.ok) return { ok: false, error: opened.error };
    // WHY: on native Windows the folder permissions alone keep other users out of the state root; elsewhere the check passes without a spawn.
    const acl = checkRootAcl(opened.root);
    if (!acl.ok) return { ok: false, error: { type: 'invalid_state_root', message: `The state root grants write access to other accounts: ${acl.entries.join(', ')}.` } };
    return { ok: true, root: opened.root, rootProbe: probeRoot(opened.root) };
  } catch (error) {
    // WHY: a sandbox denies the creation of the root itself, which is the same denial as a failed write probe.
    return { ok: true, root: null, rootProbe: { ok: false, code: error.code ?? 'UNKNOWN' } };
  }
};

/**
 * Applies the launch gate to one companion call: the delegation marker and the name signals first, then the root and bind probes, then the agy candidate and its cached version window.
 *
 * A refusal at the first stage writes nothing, so a sandboxed call never creates the state root.
 * The later stages open the state root and probe a write; a call that starts agy also probes a
 * loopback bind. The candidate check reads the cached installation entry and starts no agy process.
 *
 * @param {string} subcommand - The companion subcommand of the call.
 * @param {Record<string, string | boolean>} options - The parsed argv options, with `state-root`.
 * @param {Record<string, string | undefined>} env - The environment of the call.
 * @param {{spawnsAgy?: boolean, hookLaunch?: boolean, cwd?: string}} [gate] - Whether the call leads to an agy process, whether a hook entry starts it and its working folder.
 * @returns {Promise<GateResult>} The verdict and the opened state root.
 */
export const gateLaunch = async (subcommand, options, env, { spawnsAgy = true, hookLaunch = false, cwd = process.cwd() } = {}) => {
  const stateRoot = options['state-root'];
  const checked = checkStateRootArgument(stateRoot, PLUGIN_ROOT);
  if (!checked.ok) return { verdict: { ok: false, error: checked.error }, root: null };
  const base = baseFacts(stateRoot, env, { cwd, hookLaunch });
  const named = launchGate(subcommand, base);
  if (!named.ok) return { verdict: named, root: null };
  const opened = openedRoot(stateRoot);
  if (!opened.ok) return { verdict: { ok: false, error: opened.error }, root: null };
  const selected = base.candidates.find((candidate) => candidate.verdict !== 'skipped');
  const probed = {
    ...base,
    rootProbe: opened.rootProbe,
    bindProbe: spawnsAgy ? await probeBind() : null,
    installation: selected && opened.root ? cachedInstallation(opened.root, selected.candidate ?? selected) : null,
  };
  return { verdict: launchGate(subcommand, probed), root: opened.root };
};
