// SPDX-License-Identifier: Apache-2.0
/** @file States what agy may do in a run: its agent file, its settings and its options. And judges from its own answers whether exactly that holds. */

import { posix } from 'node:path';
import { toPermissionFacts } from './agy-events.mjs';
import { toolPath } from './agy-tools.mjs';
import { compareVersions } from './agy-versions.mjs';
import { isWithin } from './confine-rules.mjs';

// WHY: from this version on agy ends with an error when it does not know an option before `--version`. So the question for the version also proves that agy knows the folder option and the one against a shared server.
const OLDEST = '1.6.1';

/** The tools that a run offers to the model. */
export const TOOLS = Object.freeze(['read_file']);

const MODE = 'request-review';

/** The name of the copy of the project in the folder of a run. */
export const PROJECT = 'project';

/** The name of the list of its files. */
export const LIST = 'list.txt';

// WHY: an address rule of agy covers every host below a name as well, and in a run without a terminal agy gives the model no tool for pages (issue 1353 of its repository). So nothing is allowed here.
const DENIED = Object.freeze(['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)']);
// Only some accounts know this action, and only they report a rule for it.
const DENIED_WHERE_KNOWN = 'unsandboxed(*)';

/**
 * Tells whether this plugin can work with a version of agy.
 *
 * @param {string} version - The version.
 * @returns {boolean} False for a version that does not prove its options.
 */
export const isSupported = (version) => compareVersions(version, OLDEST) >= 0;

/**
 * The agent as which agy runs. It gets no tool, rule, skill, connector or hook but the named tools.
 *
 * WHY: no rule of agy covers its web search and its subagents, so the only control over them is an agent that does not have them.
 *
 * @param {{attempt: number, files: string, hasProject: boolean}} run - The attempt, the working folder, and whether a copy of a project lies there.
 * @returns {{name: string, text: string}} The name and the content of the agent file.
 */
export const agentOf = ({ attempt, files, hasProject }) => {
  const name = `agy-plugin-${attempt}`;
  const place = hasProject
    ? `The project is the folder ${files}/${PROJECT}. It is a copy that you can read and not change. The file ${files}/${LIST} names all of its files, one on each line. Paths must be absolute.`
    : 'This task comes without files.';
  return {
    name,
    text: [
      '---', `name: ${name}`, 'description: Runs one task with the rights that it was granted', 'mainAgent: true', 'subagent: false', 'excludeDefaultComponents: true', 'inheritCustomizations: false', 'inheritMcp: false', `tools: [${TOOLS.join(', ')}]`, '---',
      '# Instructions', 'Do what the user asks with the tools that you have. If you lack a tool that the task needs, say so.', place, '',
    ].join('\n'),
  };
};

/**
 * The settings of a run. They hold for the run alone and replace every list of the same name.
 *
 * @param {string[]} closed - The places that agy itself needs and its tools must not read.
 * @returns {object} The settings.
 */
export const settingsFor = (closed) => ({
  agentMode: '',
  toolPermission: MODE,
  allowNonWorkspaceAccess: false,
  permissions: { allow: [], ask: [], deny: [...DENIED, DENIED_WHERE_KNOWN, ...closed.map((path) => `read_file(${path})`)] },
});

// WHY: a shared server of agy would run outside of the confinement.
const optionsOf = (home) => [`--gemini_dir=${home}`, '--no-server'];

/**
 * The options that ask agy for its version.
 *
 * @param {string} home - The folder of agy.
 * @returns {string[]} The arguments.
 */
export const versionArgs = (home) => [...optionsOf(home), '--version'];

/**
 * The options that let agy list the rules that hold. No model is asked.
 *
 * @param {{home: string, settings: string, log: string}} paths - The folder of agy, the settings and the log.
 * @returns {string[]} The arguments.
 */
export const rulesArgs = ({ home, settings, log }) => [...optionsOf(home), '-p', '/permissions', '--output-format', 'json', '--settings', settings, '--log-file', log];

/**
 * The options of a run. They hold no word of the task.
 *
 * @param {{home: string, settings: string, log: string, agent: string, printTimeout: string}} run - The folder of agy, the settings, the log, the name of the agent and the time limit as agy reads it.
 * @returns {string[]} The arguments.
 */
export const runArgs = ({ home, settings, log, agent, printTimeout }) => [
  ...optionsOf(home), '--input-format', 'stream-json', '--output-format', 'stream-json', '--settings', settings, '--agent', agent, '--disable-slash-commands', '--print-timeout', printTimeout, '--log-file', log,
];

/**
 * Judges the list of rules that agy reports.
 *
 * @param {string} answer - What agy printed.
 * @param {ReturnType<typeof settingsFor>} settings - The settings that it was started with.
 * @returns {string | null} The first reason why these are not exactly the rules of the run, or null.
 */
export const rulesFault = (answer, { permissions }) => {
  const { readable, rules, status, numTurns, conversationId } = toPermissionFacts(answer);
  if (!readable || status !== 'SUCCESS') return 'agy gave no list of its rules';
  if (numTurns !== 0 || conversationId !== '') return 'agy asked a model';
  if (rules.some(({ kind }) => kind === 'allow')) return 'a rule allows more than the task may do';
  const denied = new Set(rules.filter(({ kind, scope }) => kind === 'deny' && scope === 'global').map(({ rule }) => rule));
  return permissions.deny.every((rule) => rule === DENIED_WHERE_KNOWN || denied.has(rule)) ? null : 'a deny rule of the task does not hold';
};

/**
 * Judges the first message of a run, which comes before agy reads the text.
 *
 * @param {{agent: string | null, permissionMode: string | null, cwd: string | null}} first - The message.
 * @param {{agent: string, cwd: string}} ordered - The agent and the folder that were ordered.
 * @returns {boolean} True when agy runs as exactly this agent, in this folder and in the ordered mode.
 */
export const isAsOrdered = (first, { agent, cwd }) => first.agent === agent && first.permissionMode === MODE && first.cwd === cwd;

/**
 * Tells whether a step of a run goes beyond what the run may do.
 *
 * WHY: the agent file limits what the model is offered, and nobody has proven that agy also refuses everything else.
 *
 * @param {{kind: string, stepType?: string, toolName?: string | null, parameters?: object | null}} event - An event of the run.
 * @param {{version: string, files: string, tools: readonly string[]}} run - The version of agy, the working folder and the tools of the run.
 * @returns {boolean} True for another tool, and for a path outside of the working folder.
 */
export const isForeign = ({ kind, stepType, toolName, parameters }, { version, files, tools }) => {
  if (kind !== 'step' || stepType !== 'tool') return false;
  if (!tools.includes(toolName)) return true;
  const path = toolPath(version, toolName, parameters);
  // A path that begins with a tilde leads to the home folder for many tools.
  return path !== null && (path.startsWith('~') || !isWithin(posix.resolve(files, path.replace(/^file:\/\//, '')), files));
};
