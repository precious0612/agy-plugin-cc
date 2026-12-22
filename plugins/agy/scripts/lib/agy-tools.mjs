// SPDX-License-Identifier: Apache-2.0
/** @file Holds the tool table per agy version and resolves tool classes, permission actions and path parameters, without effects. */

/** The permission actions of a rule `action(target)`: the documented ones, and `custom`, which agy names only in denials of tools without an action of their own. */
export const ACTION_KINDS = Object.freeze(['read_file', 'write_file', 'command', 'unsandboxed', 'mcp', 'execute_url', 'read_url', 'custom']);

/**
 * Classifies a permission rule without retaining its target.
 *
 * @param {string} rule - A permission list entry.
 * @returns {Readonly<{action: string, targetsAll: boolean}>} The known action or other, and whether its target is a wildcard.
 */
export const ruleSummary = (rule) => {
  const match = /^([a-z_]+)\((.*)\)$/s.exec(rule.trim());
  const action = match && ACTION_KINDS.includes(match[1]) ? match[1] : 'other';
  return Object.freeze({ action, targetsAll: match?.[2].trim() === '*' });
};

/**
 * The class of a tool: read, effect, web, fan-out or unknown.
 *
 * @typedef {'read' | 'effect' | 'web' | 'fanout' | 'unknown'} ToolClass
 */

// WHY: step events show these canonical names on agy 1.5.20; the init list names write_to_file, which steps never show.
const TABLE_1_5_20 = Object.freeze({
  read: Object.freeze(['read_file']),
  effect: Object.freeze(['write_file', 'run_command']),
  web: Object.freeze(['read_url_content', 'search_web']),
  // WHY: these tools start an agy subagent, and no probe shows whether deny rules bind subagents.
  fanout: Object.freeze(['invoke_subagent', 'browser_subagent']),
  command: 'run_command',
  // WHY: tools name their path parameter differently; a step reads the first one that it carries.
  pathParameters: Object.freeze(['Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'File', 'path', 'file_path', 'target_file']),
});

/**
 * The tool table of each agy version that a recording covers.
 *
 * A version without its own entry uses the newest entry at or below it. A version below every
 * entry, or an unknown version, uses the oldest entry.
 */
export const TOOL_TABLES = Object.freeze({
  '1.5.20': TABLE_1_5_20,
  '1.5.25': TABLE_1_5_20,
});

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

const parts = (version) => {
  const match = VERSION.exec(version ?? '');
  return match ? match.slice(1).map(Number) : null;
};

const compareParts = (left, right) => left.reduce((order, value, at) => order || value - right[at], 0);

const ENTRIES = Object.keys(TOOL_TABLES)
  .map((version) => ({ version, parts: parts(version) }))
  .sort((left, right) => compareParts(left.parts, right.parts));

/**
 * Selects the tool table that applies to an agy version.
 *
 * @param {string} version - The agy version of the run, or unknown.
 * @returns {{version: string, table: {read: readonly string[], effect: readonly string[], web: readonly string[], fanout: readonly string[]}, exact: boolean}} The entry version, its table and whether the entry belongs to the run version itself.
 */
export const tableFor = (version) => {
  const wanted = parts(version);
  const below = wanted ? ENTRIES.filter((entry) => compareParts(entry.parts, wanted) <= 0) : [];
  const chosen = below.at(-1) ?? ENTRIES[0];
  return { version: chosen.version, table: TOOL_TABLES[chosen.version], exact: chosen.version === version };
};

/**
 * Sorts one tool of a run into its class by the tool table of the agy version.
 *
 * @param {string} version - The agy version of the run.
 * @param {string} name - The tool name of the step.
 * @returns {ToolClass} The class; a tool the table does not know is unknown.
 */
export const toolClass = (version, name) => {
  const { table } = tableFor(version);
  if (typeof name !== 'string') return 'unknown';
  if (table.read.includes(name)) return 'read';
  if (table.effect.includes(name)) return 'effect';
  if (table.web.includes(name)) return 'web';
  if (table.fanout.includes(name)) return 'fanout';
  return 'unknown';
};

// WHY: the quoted target can contain text that looks like the permission reason.
/** Matches the prefix of an agy permission-check error, capturing the quoted target before the colon. */
export const PERMISSION_ERROR_PREFIX = /^permission check failed for \w+ ("(?:[^"\\]|\\.)*"):\s*/;

/**
 * Resolves a denial's tool name to the permission action agy checks.
 *
 * @param {string | null | undefined} name - The canonical tool name.
 * @param {string | null} [stepError] - The error text of a denied step, when available.
 * @returns {string | null} The permission action, or null when the tool has no known action.
 */
export const permissionAction = (name, stepError = null) => {
  const table = TABLE_1_5_20;
  // WHY: the command step name is the same inside and outside the sandbox.
  if (name === table.command) {
    const reason = (stepError ?? '').replace(PERMISSION_ERROR_PREFIX, '');
    return /^(?:Permission denied for|(?:user )?denied permission for) unsandboxed\(/.test(reason) ? 'unsandboxed' : 'command';
  }
  if (name === 'read_url_content') return 'read_url';
  if (name === 'search_web' || name === 'manage_task') return 'custom';
  if (table.effect.includes(name)) return 'write_file';
  if (table.read.includes(name)) return 'read_file';
  if (typeof name === 'string' && /^browser_|_browser_(?:url|page)$/.test(name)) return 'execute_url';
  return null;
};

/**
 * Names the command tool of an agy version, the tool whose steps start shell processes.
 *
 * @param {string} version - The agy version of the run.
 * @returns {string} The canonical name of the command tool.
 */
export const commandTool = (version) => tableFor(version).table.command;

/**
 * Tells whether a step is the command tool in a sandboxed job.
 *
 * @param {{name: string | null}} step - The tool step.
 * @param {string | null | undefined} version - The agy version of the run.
 * @param {string | null | undefined} mode - The job's command mode.
 * @returns {boolean} True for a command whose job permits sandboxed commands.
 */
export const isSandboxedCommand = (step, version, mode) => mode === 'sandboxed' && step.name === commandTool(version);

/**
 * Reads the path that a tool step names, from the path parameter that the tool table of the version lists first among the parameters of the step.
 *
 * @param {string} version - The agy version of the run.
 * @param {string | null} name - The tool name of the step; command and web tools have no workspace path.
 * @param {object | null} parameters - The parameters of the step.
 * @returns {string | null} The path as the step names it, or null when the step names none.
 */
export const toolPath = (version, name, parameters) => {
  const { table } = tableFor(version);
  if (name === table.command || table.web.includes(name)) return null;
  const key = table.pathParameters.find((parameter) => typeof parameters?.[parameter] === 'string');
  return key ? parameters[key] : null;
};
