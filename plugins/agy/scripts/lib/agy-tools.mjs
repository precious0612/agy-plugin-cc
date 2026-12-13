// SPDX-License-Identifier: Apache-2.0
/** @file Holds the tool table per agy version and sorts each tool by its canonical name into its class, without effects. */

/**
 * The class of a tool: read, effect, fan-out or unknown.
 *
 * @typedef {'read' | 'effect' | 'fanout' | 'unknown'} ToolClass
 */

// WHY: step events show these canonical names on agy 1.5.20; the init list names write_to_file, which steps never show.
const TABLE_1_5_20 = Object.freeze({
  read: Object.freeze(['read_file']),
  effect: Object.freeze(['write_file', 'run_command']),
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
 * @returns {{version: string, table: {read: readonly string[], effect: readonly string[], fanout: readonly string[]}, exact: boolean}} The entry version, its table and whether the entry belongs to the run version itself.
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
  if (table.fanout.includes(name)) return 'fanout';
  return 'unknown';
};

/**
 * Names the command tool of an agy version, the tool whose steps start shell processes.
 *
 * @param {string} version - The agy version of the run.
 * @returns {string} The canonical name of the command tool.
 */
export const commandTool = (version) => tableFor(version).table.command;

/**
 * Reads the path that a tool step names, from the path parameter that the tool table of the version lists first among the parameters of the step.
 *
 * @param {string} version - The agy version of the run.
 * @param {string | null} name - The tool name of the step; every tool of a version shares its parameter list.
 * @param {object | null} parameters - The parameters of the step.
 * @returns {string | null} The path as the step names it, or null when the step names none.
 */
export const toolPath = (version, name, parameters) => {
  const key = tableFor(version).table.pathParameters.find((parameter) => typeof parameters?.[parameter] === 'string');
  return key ? parameters[key] : null;
};
