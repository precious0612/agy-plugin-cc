// SPDX-License-Identifier: Apache-2.0
/** @file Reads the documented agy configuration files that a run inherits, read-only, into the inheritance record and the user's permission lists. */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import process from 'node:process';
import { HOOK_EVENTS } from './agy-conflicts.mjs';
import { ruleSummary } from './agy-tools.mjs';
import { AdapterError } from './backend-error.mjs';
import { SCHEMA_VERSION } from './state.mjs';

const POSIX = process.platform !== 'win32';
const USER_SETTINGS = ['.gemini', 'antigravity-cli', 'settings.json'];

// WHY: a file above this size counts as unreadable, so one hostile file cannot stall the read before a spawn.
const READ_CAP_BYTES = 1024 * 1024;
// WHY: agy truncates a rule file above this size, so the record marks it for the large-rule notice.
const RULE_TRUNCATION_BYTES = 24_000;

// WHY: only documented enum values enter the record as they are; any other saved value becomes `unknown`.
const ENUM_KEYS = Object.freeze({
  agentMode: Object.freeze(['', 'auto', 'accept-edits', 'plan']),
  toolPermission: Object.freeze(['request-review', 'proceed-in-sandbox', 'strict', 'always-proceed']),
  artifactReviewPolicy: Object.freeze(['asks-for-review', 'agent-decides', 'always-proceed']),
  modelProvider: Object.freeze(['', 'gemini']),
});
const BOOLEAN_KEYS = Object.freeze(['allowNonWorkspaceAccess', 'enableTerminalSandbox', 'disableSlashCommands', 'useG1Credits']);

const WORKSPACE_PATHS = Object.freeze([
  ['AGENTS.md', 'workspace rule'],
  ['GEMINI.md', 'workspace rule'],
  ['.agents/AGENTS.md', 'workspace rule'],
  ['.agents/GEMINI.md', 'workspace rule'],
  ['.agents/rules', 'workspace rules'],
  ['.agents/hooks.json', 'hooks'],
  ['.agents/mcp_config.json', 'mcpServers'],
  ['.agents/agents', 'agents'],
  ['.agents/skills', 'skills'],
  ['.agents/skills.json', 'workspace list'],
  ['.agents/plugins.json', 'workspace list'],
  ['.agents/plugins', 'workspace plugins'],
]);

// WHY: agy also recognizes these legacy names of the `.agents/` folder, so each `.agents/` path is listed under them with the same reading.
const LEGACY_AGENTS_FOLDERS = Object.freeze(['.agent', '_agents', '_agent']);
const AGENTS_PREFIX = '.agents/';

const legacyWorkspacePaths = () =>
  LEGACY_AGENTS_FOLDERS.flatMap((folder) =>
    WORKSPACE_PATHS.filter(([path]) => path.startsWith(AGENTS_PREFIX)).map(([path, reading]) => [`${folder}/${path.slice(AGENTS_PREFIX.length)}`, reading]),
  );

/**
 * The paths that the reader may open, relative to HOME or to the workspace root, with the reading that each one gets.
 *
 * The workspace paths hold every `.agents/` path a second time under each legacy folder name that
 * agy recognizes: `.agent/`, `_agents/` and `_agent/`. The reader opens no other path. It never
 * opens a token file, the keyring, conversations, logs or the Gemini CLI files
 * `~/.gemini/settings.json` and `~/.gemini/oauth_creds.json`.
 */
export const LISTED_PATHS = Object.freeze({
  user: Object.freeze([
    ['.gemini/antigravity-cli/settings.json', 'settings'],
    ['.gemini/config/config.json', 'shared config'],
    ['.gemini/config/projects', 'project grants'],
    ['.gemini/AGENTS.md', 'global rule'],
    ['.gemini/GEMINI.md', 'global rule'],
    ['.gemini/config/AGENTS.md', 'global rule'],
    ['.gemini/config/GEMINI.md', 'global rule'],
    ['.gemini/config/rules', 'global rules'],
    ['.gemini/config/hooks.json', 'hooks'],
    ['.gemini/config/mcp_config.json', 'mcpServers'],
    ['.gemini/skills', 'skills'],
    ['.gemini/antigravity-cli/skills', 'skills'],
    ['.agents/skills', 'skills'],
    ['.gemini/config/skills', 'skills'],
    ['.gemini/config/agents', 'agents'],
    ['.gemini/config/plugins', 'plugins'],
  ]),
  workspace: Object.freeze([...WORKSPACE_PATHS, ...legacyWorkspacePaths()]),
});

// WHY: these roots hold agy's own tokens, conversations and logs beside the listed paths, so a link into them must land on a listed path.
const CONFIG_ROOTS = Object.freeze(['.gemini', '.agents']);
// WHY: a followed link must never reach a keyring, even outside the configuration roots.
const KEYRING_FOLDERS = Object.freeze(['Library/Keychains', '.local/share/keyrings']);
const CREDENTIAL_NAME = /token|oauth|credential|keychain|keyring|secret/i;
// WHY: a plugin name joins a path, so it must stay one plain segment inside the plugins folder.
const PLAIN_SEGMENT = /^(?!\.{1,2}$)[^/\\\0]+$/;

/**
 * The summary of one permission list of the CLI settings file. It keeps action kinds and counts, never a rule target.
 *
 * @typedef {object} PermissionListSummary
 * @property {number} count - The number of rules in the list.
 * @property {Record<string, number>} kinds - The number of rules per action kind, such as `read_file` or `command`.
 * @property {string[]} targetsAll - The action kinds that hold a rule whose target is `*`.
 */

/**
 * The saved values of the user's CLI settings file, as one read saw them.
 *
 * Each enum key holds its saved value when it lies in the documented value set, `unknown` for any
 * other saved value and null when the key is absent. The record never holds the content of a saved
 * `gcp` object, only its presence.
 *
 * @typedef {object} CliSettingsSummary
 * @property {string} fileLabel - The label of the file, `~/.gemini/antigravity-cli/settings.json`.
 * @property {boolean} present - Whether the file exists.
 * @property {boolean} readable - Whether the reader read and parsed it; false for a file above the read cap, an unparsable file and a link that the reader does not follow.
 * @property {boolean} linked - Whether the reader followed a user-scope link to a regular file to reach it.
 * @property {string | null} agentMode - The saved agentMode.
 * @property {string | null} toolPermission - The saved toolPermission, such as `strict` or `request-review`.
 * @property {boolean | null} allowNonWorkspaceAccess - The saved allowNonWorkspaceAccess.
 * @property {boolean | null} enableTerminalSandbox - The saved enableTerminalSandbox.
 * @property {string | null} artifactReviewPolicy - The saved artifactReviewPolicy.
 * @property {boolean | null} disableSlashCommands - The saved disableSlashCommands.
 * @property {string | null} modelProvider - The saved modelProvider, such as `gemini`.
 * @property {boolean | null} useG1Credits - The saved useG1Credits.
 * @property {string | null} model - The saved model name; untrusted text.
 * @property {{allow: PermissionListSummary, ask: PermissionListSummary, deny: PermissionListSummary}} permissions - The summary of each permission list.
 * @property {boolean} trustsCwd - Whether trustedWorkspaces holds the cwd of the run.
 * @property {boolean} gcpPresent - Whether a saved `gcp` object exists.
 */

/**
 * One configuration part that the reader found outside the CLI settings file.
 *
 * @typedef {object} InheritedPart
 * @property {'grants' | 'global rule' | 'workspace rule' | 'hooks' | 'mcpServers' | 'skills' | 'agents' | 'agy plugin' | 'workspace customization'} part - The kind of the part.
 * @property {'user' | 'agy plugin' | 'workspace'} scope - The scope that supplies the part.
 * @property {string} fileLabel - The label of the file or folder, relative to HOME (`~/…`) or to the workspace root (`./…`); never an absolute path.
 * @property {boolean} linked - Whether the reader followed a user-scope link to reach the part; the reader follows no workspace link.
 * @property {number} [bytes] - The byte size of a rule file.
 * @property {string} [digest] - The sha256 of a global rule file.
 * @property {boolean} [truncated] - Whether a rule file exceeds 24,000 bytes.
 * @property {boolean} [sharedWithGeminiCli] - Whether Gemini CLI reads the same file, which marks `~/.gemini/GEMINI.md`.
 * @property {Record<string, number>} [counts] - Entry counts, such as hook entries per event, shared allow grants, project files or entries per folder.
 * @property {{name: string, transport?: string, command?: string, enabled?: boolean}[]} [entries] - Named entries: MCP servers with their transport kind and the base name of a stdio command, and agy plugins or plugin folders with their enabled flag; every name is untrusted text.
 */

/**
 * One listed path that the reader could not read. A read error never fails the job, except K3.
 *
 * @typedef {object} ReadError
 * @property {string} fileLabel - The label of the path.
 * @property {'user' | 'agy plugin' | 'workspace'} scope - The scope of the path.
 * @property {'unreadable' | 'unparsable' | 'above cap' | 'link not followed' | 'not a regular file'} reason - Why the read failed.
 */

/**
 * The inheritance record of one job, `inherited.json` in the job folder.
 *
 * The worker writes it once, right before the first agy spawn of the job, and never changes it.
 * It lists what the plugin can read of the configuration that agy loads, in the user, agy plugin and
 * workspace scopes; it does not prove what agy loads. It holds names, counts, sizes, digests,
 * documented enum values and the action kinds of the permission lists. It never holds a credential,
 * a hook command, an MCP argument, an environment value, a header, a URL or a rule target, and the
 * reader never opens a credential store, a token file, the keyring, conversations, logs or a Gemini
 * CLI file. In the user scope the reader follows a link into the listed paths or to a regular file
 * outside them, after a real-path check against those exclusions; it follows no workspace link.
 *
 * @typedef {object} InheritanceRecord
 * @property {number} schemaVersion - The record schema version.
 * @property {string} digest - The sha256 of the normalized record without this field; a follow-up compares it with the digest of its predecessor.
 * @property {string} readScope - The `scope` argument of the read: the job class, or `setup`.
 * @property {CliSettingsSummary} settings - The saved values of the user's CLI settings file.
 * @property {InheritedPart[]} parts - Every other part that the reader found, each with its scope, file label and, for a rule file, its digest.
 * @property {{geminiApiKey: boolean, adcAuth: boolean}} environment - The presence of GEMINI_API_KEY and AGY_ADC_AUTH in the agy environment, never their values.
 * @property {ReadError[]} readErrors - Each listed path that the reader could not read, with the reason.
 */

const settingsText = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new AdapterError('inherited_config_conflict', `The agy CLI settings file cannot be read (${error.code}).`);
  }
};

/**
 * Reads the three permission lists of the user's agy CLI settings file.
 *
 * A missing file holds no rule. A file that cannot be read or parsed refuses the run, because an
 * overlay without the user's rules would drop them for the session.
 *
 * @param {Record<string, string | undefined>} env - The environment that names the home folder.
 * @returns {import('./agy-profiles.mjs').UserLists} The user's three lists.
 * @throws {AdapterError} When the file exists but cannot be read or parsed.
 */
export const readUserLists = (env) => {
  const home = POSIX ? env.HOME : env.USERPROFILE;
  if (!home) return EMPTY_LISTS;
  const text = settingsText(join(home, ...USER_SETTINGS));
  if (text === undefined) return EMPTY_LISTS;
  try {
    return permissionLists(JSON.parse(text)?.permissions ?? {});
  } catch {
    throw new AdapterError('inherited_config_conflict', 'The agy CLI settings file does not parse as JSON.');
  }
};

// MARK: - Path checks

const segments = (relative) => relative.split('/');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
const within = (path, folder) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

const withoutTrailingSeparators = (path) => {
  let end = path.length;
  while (end > 1 && (path[end - 1] === '/' || path[end - 1] === '\\')) end -= 1;
  return path.slice(0, end);
};

const realOrNull = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/**
 * Builds the real-path view of one read: the real HOME, the real workspace root, the listed user paths and the excluded roots.
 *
 * A linked configuration root, such as `~/.gemini` in a dotfiles folder, keeps its listed paths
 * and its exclusions, because both also hold under the real path of the root. A listed path that
 * is itself a link gains nothing: its target must pass the link rules.
 *
 * @param {string} home - The HOME of the agy environment.
 * @param {string} cwd - The working folder of the run.
 * @returns {{home: string, cwd: string, listed: string[], roots: string[]}} The bases of the read.
 */
const basesOf = (home, cwd) => {
  const realHome = (home && realOrNull(home)) || home || '';
  const under = (relative) => join(realHome, ...segments(relative));
  const rootsOf = Object.fromEntries(CONFIG_ROOTS.map((root) => [root, [...new Set([under(root), realOrNull(under(root)) ?? under(root)])]]));
  const listed = LISTED_PATHS.user.flatMap(([relative]) => {
    const [root, ...rest] = segments(relative);
    return rootsOf[root].map((base) => join(base, ...rest));
  });
  return {
    home: realHome,
    cwd: (cwd && realOrNull(cwd)) || cwd || '',
    listed: realHome ? listed : [],
    roots: realHome ? [...Object.values(rootsOf).flat(), ...KEYRING_FOLDERS.map(under)] : [],
  };
};

/**
 * Places the real path of a user-scope link: inside a listed path, outside every excluded path, or excluded.
 *
 * A real path inside a listed path is followed. Outside the listed paths the reader follows only a
 * regular file, and only when it avoids the agy configuration roots, the keyring folders and file
 * names that point to a credential. The decision needs no access to the real path itself, so the
 * reader never touches an excluded file.
 *
 * @param {string} real - The real path of the link.
 * @param {{listed: string[], roots: string[]}} bases - The bases of the read.
 * @returns {'listed' | 'outside' | 'excluded'} Where the real path lies.
 */
const linkTarget = (real, bases) => {
  if (bases.listed.some((listed) => within(real, listed))) return 'listed';
  const base = real.split(sep).pop() ?? '';
  return bases.roots.some((root) => within(real, root)) || CREDENTIAL_NAME.test(base) ? 'excluded' : 'outside';
};

const presence = (path) => {
  // WHY: without a HOME or a cwd the listed path stays relative, and a relative path would read the worker's own folder.
  if (!isAbsolute(path)) return 'absent';
  try {
    lstatSync(path);
    return 'present';
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'absent' : 'unreadable';
  }
};

const statOrNull = (real) => {
  try {
    return statSync(real);
  } catch {
    return null;
  }
};

const shapeError = (stats, expected) => {
  if (expected === 'file' && !stats.isFile()) return 'not a regular file';
  if (expected === 'folder' && !stats.isDirectory()) return 'not a regular file';
  return expected === 'file' && stats.size > READ_CAP_BYTES ? 'above cap' : null;
};

/**
 * Opens one listed path without reading it: whether it exists, where it leads and why the reader stops.
 *
 * @param {string} path - The lexical path under the real HOME or the real workspace root.
 * @param {'user' | 'workspace'} scope - The scope of the path; only the user scope follows links.
 * @param {'file' | 'folder'} expected - Whether the reading needs a regular file or a folder.
 * @param {{listed: string[], roots: string[]}} bases - The bases of the read.
 * @returns {{absent: true} | {error: ReadError['reason']} | {real: string, linked: boolean, size: number}} The outcome of the check.
 */
const openPath = (path, scope, expected, bases) => {
  const found = presence(path);
  if (found !== 'present') return found === 'absent' ? { absent: true } : { error: found };
  const real = realOrNull(path);
  if (real === null) return { error: 'link not followed' };
  const linked = real !== path;
  const target = linked ? linkTarget(real, bases) : 'listed';
  if (linked && (scope === 'workspace' || target === 'excluded')) return { error: 'link not followed' };
  const stats = statOrNull(real);
  if (stats === null) return { error: 'unreadable' };
  if (target === 'outside' && !stats.isFile()) return { error: 'link not followed' };
  const error = shapeError(stats, expected);
  return error ? { error } : { real, linked, size: stats.size };
};

const readBytes = (real) => {
  try {
    return { bytes: readFileSync(real) };
  } catch {
    return { error: 'unreadable' };
  }
};

const parseJson = (bytes) => {
  try {
    return { value: JSON.parse(bytes.toString('utf8')) };
  } catch {
    return { error: 'unparsable' };
  }
};

const listNames = (real) => {
  try {
    return { names: readdirSync(real).filter((name) => !name.startsWith('.')).sort() };
  } catch {
    return { error: 'unreadable' };
  }
};

// MARK: - Readings

/**
 * Reads one listed path into its findings: parts and read errors.
 *
 * @typedef {object} Findings
 * @property {InheritedPart[]} parts - The parts found.
 * @property {ReadError[]} readErrors - The paths that could not be read.
 */

const none = Object.freeze({ parts: [], readErrors: [] });
const failure = (fileLabel, scope, reason) => ({ parts: [], readErrors: [{ fileLabel, scope, reason }] });
const found = (...parts) => ({ parts, readErrors: [] });
const merge = (list) => ({ parts: list.flatMap((item) => item.parts), readErrors: list.flatMap((item) => item.readErrors) });

/**
 * Opens a listed file and hands its bytes to a reading.
 *
 * @param {object} target - The path, its label, its scope and the bases of the read.
 * @param {(bytes: Buffer, opened: {linked: boolean, size: number}) => Findings} reading - What the reader keeps of the bytes.
 * @returns {Findings} The findings.
 */
const withFile = ({ path, label, scope, bases }, reading) => {
  const opened = openPath(path, scope, 'file', bases);
  if (opened.absent) return none;
  if (opened.error) return failure(label, scope, opened.error);
  const read = readBytes(opened.real);
  return read.error ? failure(label, scope, read.error) : reading(read.bytes, opened);
};

const withJson = (target, reading) =>
  withFile(target, (bytes, opened) => {
    const parsed = parseJson(bytes);
    return parsed.error ? failure(target.label, target.scope, parsed.error) : reading(parsed.value, opened);
  });

const withFolder = ({ path, label, scope, bases }, reading) => {
  const opened = openPath(path, scope, 'folder', bases);
  if (opened.absent) return none;
  if (opened.error) return failure(label, scope, opened.error);
  const listed = listNames(opened.real);
  return listed.error ? failure(label, scope, listed.error) : reading(listed.names, opened);
};

const ruleFile = (part, target, sharedWithGeminiCli) =>
  withFile(target, (bytes, opened) =>
    found({
      part,
      scope: target.scope,
      fileLabel: target.label,
      linked: opened.linked,
      bytes: bytes.length,
      ...(part === 'global rule' ? { digest: createHash('sha256').update(bytes).digest('hex') } : {}),
      truncated: bytes.length > RULE_TRUNCATION_BYTES,
      ...(sharedWithGeminiCli ? { sharedWithGeminiCli: true } : {}),
    }),
  );

const folderCount = (part, target, filter = () => true) =>
  withFolder(target, (names, opened) =>
    found({ part, scope: target.scope, fileLabel: `${target.label}/`, linked: opened.linked, counts: { entries: names.filter(filter).length } }),
  );

/**
 * Counts the hook entries per documented event; a disabled hook definition counts no entry.
 *
 * @param {unknown} config - The parsed hooks file.
 * @returns {Record<string, number>} The entry count per event, each event present.
 */
const hookCounts = (config) => {
  const definitions = isObject(config) ? Object.entries(config) : [];
  const counted = (event) =>
    definitions.reduce((total, [name, definition]) => {
      if (name === event && Array.isArray(definition)) return total + definition.length;
      if (!isObject(definition) || definition.enabled === false || !Array.isArray(definition[event])) return total;
      return total + definition[event].length;
    }, 0);
  return Object.fromEntries(HOOK_EVENTS.map((event) => [event, counted(event)]));
};

const commandBase = (command) => command.trim().split(/\s+/)[0].split(/[\\/]/).pop();

/**
 * Lists the MCP servers of a configuration file: names, transport kinds and stdio command base names only.
 *
 * @param {unknown} config - The parsed MCP configuration file.
 * @returns {{name: string, transport: string, command?: string}[]} The servers.
 */
const mcpEntries = (config) =>
  Object.entries(isObject(config) && isObject(config.mcpServers) ? config.mcpServers : {}).map(([name, server]) => {
    const spec = isObject(server) ? server : {};
    if (typeof spec.command === 'string' && spec.command.trim() !== '') return { name, transport: 'stdio', command: commandBase(spec.command) };
    const remote = ['serverUrl', 'httpUrl', 'url'].some((key) => typeof spec[key] === 'string');
    return { name, transport: remote ? 'http' : 'unknown' };
  });

/**
 * Lists the agy plugins that the shared configuration names, with their enabled flags.
 *
 * @param {unknown} plugins - The `plugins` value of `~/.gemini/config/config.json`: a list of names or objects, or a map from name to an object or a flag.
 * @returns {{name: string, enabled: boolean}[]} The plugins.
 */
const pluginList = (plugins) => {
  const fromItem = (item) => {
    if (typeof item === 'string') return { name: item, enabled: true };
    return isObject(item) && typeof item.name === 'string' ? { name: item.name, enabled: item.enabled !== false } : null;
  };
  if (Array.isArray(plugins)) return plugins.map(fromItem).filter(Boolean);
  if (!isObject(plugins)) return [];
  return Object.entries(plugins).map(([name, value]) => ({ name, enabled: isObject(value) ? value.enabled !== false : value !== false }));
};

const userTarget = (bases, relative) => ({ path: join(bases.home, ...segments(relative)), label: `~/${relative}`, scope: 'user', bases });
const workspaceTarget = (bases, relative) => ({ path: join(bases.cwd, ...segments(relative)), label: `./${relative}`, scope: 'workspace', bases });

const pluginParts = (bases, plugins) =>
  merge(
    plugins.map(({ name, enabled }) => {
      const relative = `.gemini/config/plugins/${name}`;
      const entry = { part: 'agy plugin', scope: 'agy plugin', fileLabel: `~/${relative}/`, linked: false, entries: [{ name, enabled }] };
      if (!enabled || !PLAIN_SEGMENT.test(name)) return found(entry);
      const count = (folder) => {
        const target = { ...userTarget(bases, `${relative}/${folder}`), scope: 'agy plugin' };
        const listed = withFolder(target, (names) => found({ count: names.length }));
        return { count: listed.parts[0]?.count ?? 0, readErrors: listed.readErrors };
      };
      const rules = count('rules');
      const agents = count('agents');
      return { parts: [{ ...entry, counts: { rules: rules.count, agents: agents.count } }], readErrors: [...rules.readErrors, ...agents.readErrors] };
    }),
  );

const sharedConfig = (bases, target) =>
  withJson(target, (config, opened) => {
    const grants = [...strings(config?.permissions?.allow), ...strings(config?.userSettings?.globalPermissionGrants?.allow)];
    const counts = { sharedAllow: grants.length, sharedCommandAllow: grants.filter((rule) => /^command/i.test(rule.trim())).length };
    const shared = { part: 'grants', scope: target.scope, fileLabel: target.label, linked: opened.linked, counts };
    const plugins = pluginParts(bases, pluginList(isObject(config) ? config.plugins : undefined));
    return { parts: [shared, ...plugins.parts], readErrors: plugins.readErrors };
  });

const globalRules = (target) =>
  withFolder(target, (names) =>
    merge(names.filter((name) => name.endsWith('.md')).map((name) => ruleFile('global rule', { ...target, path: join(target.path, name), label: `${target.label}/${name}` }, false))),
  );

const listEntries = (value) => {
  if (Array.isArray(value)) return value.length;
  return isObject(value) ? Object.keys(value).length : 0;
};

/**
 * Reads one listed path by the reading that the path list names.
 *
 * @param {'user' | 'workspace'} scope - The scope of the path.
 * @param {string} relative - The path relative to HOME or to the workspace root.
 * @param {string} reading - The reading of the path list.
 * @param {object} bases - The bases of the read.
 * @returns {Findings} The findings.
 */
const readListed = (scope, relative, reading, bases) => {
  const target = scope === 'user' ? userTarget(bases, relative) : workspaceTarget(bases, relative);
  const jsonPart = (part, extract) =>
    withJson(target, (config, opened) => found({ part, scope: target.scope, fileLabel: target.label, linked: opened.linked, ...extract(config) }));
  switch (reading) {
    case 'shared config':
      return sharedConfig(bases, target);
    case 'project grants':
      return withFolder(target, (names, opened) =>
        found({ part: 'grants', scope: 'user', fileLabel: `${target.label}/`, linked: opened.linked, counts: { projectFiles: names.filter((name) => name.endsWith('.json')).length } }),
      );
    case 'global rule':
      return ruleFile('global rule', target, relative === '.gemini/GEMINI.md');
    case 'global rules':
      return globalRules(target);
    case 'workspace rule':
      return ruleFile('workspace rule', target, false);
    case 'workspace rules':
      return folderCount('workspace rule', target);
    case 'hooks':
      return jsonPart('hooks', (config) => ({ counts: hookCounts(config) }));
    case 'mcpServers':
      return jsonPart('mcpServers', (config) => ({ entries: mcpEntries(config) }));
    case 'skills':
    case 'agents':
      return folderCount(reading, target);
    case 'workspace list':
      return jsonPart('workspace customization', (config) => ({ counts: { entries: listEntries(config) } }));
    case 'workspace plugins':
      return withFolder(target, (names, opened) =>
        found({ part: 'agy plugin', scope: 'workspace', fileLabel: `${target.label}/`, linked: opened.linked, entries: names.map((name) => ({ name })) }),
      );
    default:
      return none;
  }
};

// MARK: - CLI settings

const listSummary = (rules) => {
  const kinds = {};
  const targetsAll = new Set();
  for (const rule of rules) {
    const { action: kind, targetsAll: wildcard } = ruleSummary(rule);
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (wildcard) targetsAll.add(kind);
  }
  return { count: rules.length, kinds, targetsAll: [...targetsAll].sort() };
};

const enumValue = (settings, key) => {
  if (!Object.hasOwn(settings, key)) return null;
  return ENUM_KEYS[key].includes(settings[key]) ? settings[key] : 'unknown';
};

const booleanValue = (settings, key) => (typeof settings[key] === 'boolean' ? settings[key] : null);

const EMPTY_LISTS = Object.freeze({ allow: Object.freeze([]), ask: Object.freeze([]), deny: Object.freeze([]) });
const permissionLists = (lists) => Object.freeze({
  allow: Object.freeze(strings(lists.allow)),
  ask: Object.freeze(strings(lists.ask)),
  deny: Object.freeze(strings(lists.deny)),
});

/**
 * Summarizes the CLI settings file and takes the user's three lists from the same bytes.
 *
 * @param {object} bases - The bases of the read.
 * @returns {{settings: CliSettingsSummary, userLists: import('./agy-profiles.mjs').UserLists, readErrors: ReadError[]}} The summary, the lists and any read error.
 */
const readSettings = (bases) => {
  const target = userTarget(bases, LISTED_PATHS.user[0][0]);
  const opened = openPath(target.path, 'user', 'file', bases);
  const blank = {
    fileLabel: target.label,
    present: !opened.absent,
    readable: false,
    linked: Boolean(opened.linked),
    agentMode: null,
    toolPermission: null,
    allowNonWorkspaceAccess: null,
    enableTerminalSandbox: null,
    artifactReviewPolicy: null,
    disableSlashCommands: null,
    modelProvider: null,
    useG1Credits: null,
    model: null,
    permissions: { allow: listSummary([]), ask: listSummary([]), deny: listSummary([]) },
    trustsCwd: false,
    gcpPresent: false,
  };
  if (opened.absent) return { settings: blank, userLists: EMPTY_LISTS, readErrors: [] };
  const refused = (reason) => ({ settings: blank, userLists: EMPTY_LISTS, readErrors: [{ fileLabel: target.label, scope: 'user', reason }] });
  if (opened.error) return refused(opened.error);
  const read = readBytes(opened.real);
  if (read.error) return refused(read.error);
  const parsed = parseJson(read.bytes);
  if (parsed.error || !isObject(parsed.value)) return refused('unparsable');
  const saved = parsed.value;
  const lists = isObject(saved.permissions) ? saved.permissions : {};
  const userLists = permissionLists(lists);
  const trusted = new Set(strings(saved.trustedWorkspaces).map(withoutTrailingSeparators));
  const settings = {
    ...blank,
    readable: true,
    ...Object.fromEntries(Object.keys(ENUM_KEYS).map((key) => [key, enumValue(saved, key)])),
    ...Object.fromEntries(BOOLEAN_KEYS.map((key) => [key, booleanValue(saved, key)])),
    model: typeof saved.model === 'string' ? saved.model : null,
    permissions: { allow: listSummary(userLists.allow), ask: listSummary(userLists.ask), deny: listSummary(userLists.deny) },
    trustsCwd: trusted.has(bases.cwd) || trusted.has(bases.lexicalCwd),
    gcpPresent: isObject(saved.gcp),
  };
  return { settings, userLists, readErrors: [] };
};

// MARK: - Record

/**
 * Serializes a value with sorted object keys, so equal content always yields equal text.
 *
 * @param {unknown} value - A JSON value.
 * @returns {string} The canonical JSON text.
 */
export const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
};

/**
 * Computes the digest of an inheritance record: the sha256 of its canonical JSON without the digest field.
 *
 * @param {Omit<InheritanceRecord, 'digest'> | InheritanceRecord} record - The record.
 * @returns {string} The hex digest.
 */
export const recordDigest = ({ digest, ...content }) => createHash('sha256').update(canonicalJson(content)).digest('hex');

const present = (value) => typeof value === 'string' && value !== '';

/**
 * Reads the configuration files of the user, of the enabled agy plugins and of the run's cwd. It never reads a credential store.
 *
 * The reader opens only the listed paths and never writes. A failed read of a listed path adds a
 * read error and never throws; the preflight decides whether a failed CLI settings read refuses
 * the job. The environment presence reads the environment that agy receives, so the preflight
 * passes the result of `agyEnv`; a read without it records both keys as absent.
 *
 * @param {string} scope - The scope of the read: the job class whose run inherits the configuration.
 * @param {string} home - The home folder of the user.
 * @param {string} cwd - The working folder of the run.
 * @param {Record<string, string | undefined>} [agyEnvironment] - The environment that agy receives, for the presence of GEMINI_API_KEY and AGY_ADC_AUTH only.
 * @returns {{record: InheritanceRecord, userLists: import('./agy-profiles.mjs').UserLists}} The inheritance record and the user's lists of the same read.
 */
export const inventory = (scope, home, cwd, agyEnvironment = {}) => {
  const bases = { ...basesOf(home, cwd), lexicalCwd: withoutTrailingSeparators(String(cwd ?? '')) };
  const { settings, userLists, readErrors } = readSettings(bases);
  const others = merge([
    ...LISTED_PATHS.user.slice(1).map(([relative, reading]) => readListed('user', relative, reading, bases)),
    ...LISTED_PATHS.workspace.map(([relative, reading]) => readListed('workspace', relative, reading, bases)),
  ]);
  const content = {
    schemaVersion: SCHEMA_VERSION,
    readScope: scope,
    settings,
    parts: others.parts,
    environment: { geminiApiKey: present(agyEnvironment.GEMINI_API_KEY), adcAuth: present(agyEnvironment.AGY_ADC_AUTH) },
    readErrors: [...readErrors, ...others.readErrors],
  };
  return { record: { ...content, digest: recordDigest(content) }, userLists };
};
