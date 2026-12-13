// SPDX-License-Identifier: Apache-2.0
/** @file Reads the listed keys of the Claude Code settings files, read-only, and reports each source that it cannot read. */

import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * One settings file that the reader tried.
 *
 * @typedef {object} SettingsSource
 * @property {'user' | 'project' | 'local' | 'managed'} scope - The settings scope; managed covers the managed file and its drop-ins.
 * @property {string} path - The file path.
 * @property {'read' | 'missing' | 'unreadable' | 'invalid'} state - The read result; an invalid file does not parse as JSON.
 */

/**
 * One value of a listed key with the scope that holds it.
 *
 * A value from a project or local file is repository text, so the report shows a fixed label for it
 * and never confirms a placement with it.
 *
 * @typedef {object} ScopedValue
 * @property {'user' | 'project' | 'local' | 'managed'} scope - The scope of the file that holds the value.
 * @property {string | number | boolean | string[] | null} value - The value of the key.
 */

/**
 * The settings view: the listed keys of every readable settings file, by key.
 *
 * @typedef {object} HostSettingsView
 * @property {string | null} configDir - The configuration folder that holds the data folder, or null when the state root lies elsewhere.
 * @property {string | null} userFile - The user settings file of that folder, or null when a visible CLAUDE_CONFIG_DIR names another folder.
 * @property {SettingsSource[]} sources - Every settings file that the reader tried.
 * @property {string[]} unreadableSources - The sources that no file read reaches: command-line, MDM and server-managed settings.
 * @property {ScopedValue[]} sandboxEnabled - The values of `sandbox.enabled`.
 * @property {ScopedValue[]} failIfUnavailable - The values of `sandbox.failIfUnavailable`.
 * @property {ScopedValue[]} allowUnsandboxedCommands - The values of `sandbox.allowUnsandboxedCommands`.
 * @property {ScopedValue[]} excludedCommands - The entries of `sandbox.excludedCommands`, one value per entry.
 * @property {ScopedValue[]} allowLocalBinding - The values of `sandbox.network.allowLocalBinding`.
 * @property {ScopedValue[]} allowWrite - The paths of `sandbox.filesystem.allowWrite`, one value per path.
 * @property {ScopedValue[]} additionalDirectories - The paths of `permissions.additionalDirectories`, one value per path.
 * @property {ScopedValue[]} editAllowPaths - The paths of the Edit allow rules, one value per path; a path that starts with a single `/` holds the root of its settings source as prefix.
 * @property {Record<string, ScopedValue[]>} policies - The values of the policy keys of the managed-policy matrix, by key.
 */

/** The folder of the managed settings file and its drop-ins on each platform. */
export const MANAGED_DIRS = Object.freeze({
  darwin: '/Library/Application Support/ClaudeCode',
  linux: '/etc/claude-code',
  win32: 'C:\\Program Files\\ClaudeCode',
});

/** The settings sources that no file read reaches. */
export const UNREADABLE_SOURCES = Object.freeze(['--settings on the command line', 'MDM or registry policies', 'server-managed settings']);

/** The policy keys of the managed-policy matrix, as dotted paths. */
export const POLICY_KEYS = Object.freeze([
  'allowManagedHooksOnly',
  'disableAllHooks',
  'allowManagedPermissionRulesOnly',
  'disableSkillShellExecution',
  'permissions.disableBypassPermissionsMode',
  'strictKnownMarketplaces',
  'blockedMarketplaces',
  'enabledPlugins',
  'requiredMinimumVersion',
]);

const EDIT_RULE = /^Edit\((.+)\)$/;

/**
 * Reads one settings file and keeps the root of its settings source.
 *
 * @param {'user' | 'project' | 'local' | 'managed'} scope - The settings scope.
 * @param {string} path - The file path.
 * @param {string} sourceRoot - The folder from which Claude Code reads an Edit rule path of this file that starts with a single `/`.
 * @returns {{source: SettingsSource, data: unknown, sourceRoot: string}} The read result, the parsed content or null, and the source root.
 */
const readSource = (scope, path, sourceRoot) => {
  try {
    return { source: { scope, path, state: 'read' }, data: JSON.parse(readFileSync(path, 'utf8')), sourceRoot };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { source: { scope, path, state: 'missing' }, data: null, sourceRoot };
    if (error instanceof SyntaxError) return { source: { scope, path, state: 'invalid' }, data: null, sourceRoot };
    return { source: { scope, path, state: 'unreadable' }, data: null, sourceRoot };
  }
};

const dropIns = (dir) => {
  try {
    return readdirSync(join(dir, 'managed-settings.d'))
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .sort()
      .map((name) => join(dir, 'managed-settings.d', name));
  } catch {
    return [];
  }
};

const at = (data, dotted) => dotted.split('.').reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), data);

const scalars = (reads, dotted) =>
  reads.flatMap(({ source, data }) => {
    const value = at(data, dotted);
    return value === undefined ? [] : [{ scope: source.scope, value }];
  });

const entries = (reads, dotted, pick = (value) => value) =>
  reads.flatMap((read) => {
    const value = at(read.data, dotted);
    return Array.isArray(value)
      ? value
          .map((item) => pick(item, read))
          .filter((item) => typeof item === 'string')
          .map((item) => ({ scope: read.source.scope, value: item }))
      : [];
  });

// WHY: settings paths can start with `~/` or `//` for the home folder and an absolute path, and the folder checks compare plain absolute paths.
const absolutePath = (home) => (value) => {
  if (value.startsWith('~/')) return home ? join(home, value.slice(2)) : value;
  if (value.startsWith('//')) return value.slice(1);
  return value;
};

// WHY: Claude Code reads an Edit rule path that starts with a single `/` from the root of the settings source that holds the rule, not from the file-system root.
const editRulePath = (home) => (rule, read) => {
  const path = typeof rule === 'string' ? EDIT_RULE.exec(rule)?.[1] : undefined;
  if (path === undefined) return undefined;
  return path.startsWith('/') && !path.startsWith('//') ? join(read.sourceRoot, path) : absolutePath(home)(path);
};

/**
 * Finds the configuration folder that holds the data folder of a state root.
 *
 * @param {string} stateRoot - The state root, `<configuration folder>/plugins/data/<id>/state`.
 * @returns {string | null} The configuration folder, or null when the state root lies elsewhere.
 */
export const configFolderOf = (stateRoot) => {
  const dataDir = dirname(stateRoot);
  const dataParent = dirname(dataDir);
  const plugins = dirname(dataParent);
  return basename(dataParent) === 'data' && basename(plugins) === 'plugins' ? dirname(plugins) : null;
};

/**
 * Reads the listed keys of the user, project, local and managed settings files. It never writes them.
 *
 * The reader takes the user file from the configuration folder above the state root, so it finds
 * that file also when the subprocess scrub removes CLAUDE_CONFIG_DIR from the environment. A
 * visible CLAUDE_CONFIG_DIR that names another folder leaves the user file unknown.
 *
 * An Edit rule path that starts with `//` names a path from the file-system root, and one that
 * starts with `~/` a path in the home folder. A path that starts with a single `/` names a path
 * from the root of its settings source: the configuration folder for the user file, the workspace
 * root for the project and local files, and the managed folder for the managed file and its
 * drop-ins. The writable-root check and check R21 therefore compare the folder that the rule covers.
 *
 * @param {string} stateRoot - The state root, `<configuration folder>/plugins/data/<id>/state`.
 * @param {string | null} configDir - The CLAUDE_CONFIG_DIR value that the environment shows, or null when absent.
 * @param {string} workspace - The workspace root whose project and local files the reader reads.
 * @param {string} platform - The operating system platform, which names the managed file paths.
 * @param {{managedDir?: string | null, home?: string | null}} [options] - The managed folder and the home folder, replaceable in tests.
 * @returns {HostSettingsView} The settings view.
 */
export const readHostSettings = (stateRoot, configDir, workspace, platform, options = {}) => {
  const configFolder = configFolderOf(stateRoot);
  const userFile = configFolder && (!configDir || resolve(configDir) === resolve(configFolder)) ? join(configFolder, 'settings.json') : null;
  const managedDir = options.managedDir === undefined ? MANAGED_DIRS[platform] ?? null : options.managedDir;
  const managed = managedDir ? [join(managedDir, 'managed-settings.json'), ...dropIns(managedDir)] : [];
  const reads = [
    ...(userFile ? [readSource('user', userFile, configFolder)] : []),
    readSource('project', join(workspace, '.claude', 'settings.json'), workspace),
    readSource('local', join(workspace, '.claude', 'settings.local.json'), workspace),
    ...managed.map((path) => readSource('managed', path, managedDir)),
  ];
  const readable = reads.filter((read) => read.data && typeof read.data === 'object');
  const absolute = absolutePath(options.home ?? null);
  const paths = (values) => values.map((value) => ({ ...value, value: absolute(value.value) }));
  return {
    configDir: configFolder,
    userFile,
    sources: reads.map((read) => read.source),
    unreadableSources: [...UNREADABLE_SOURCES],
    sandboxEnabled: scalars(readable, 'sandbox.enabled'),
    failIfUnavailable: scalars(readable, 'sandbox.failIfUnavailable'),
    allowUnsandboxedCommands: scalars(readable, 'sandbox.allowUnsandboxedCommands'),
    excludedCommands: entries(readable, 'sandbox.excludedCommands'),
    allowLocalBinding: scalars(readable, 'sandbox.network.allowLocalBinding'),
    allowWrite: paths(entries(readable, 'sandbox.filesystem.allowWrite')),
    additionalDirectories: paths(entries(readable, 'permissions.additionalDirectories')),
    editAllowPaths: entries(readable, 'permissions.allow', editRulePath(options.home ?? null)),
    policies: Object.fromEntries(POLICY_KEYS.map((key) => [key, scalars(readable, key)])),
  };
};

