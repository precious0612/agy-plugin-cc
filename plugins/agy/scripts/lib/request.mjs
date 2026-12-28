// SPDX-License-Identifier: Apache-2.0
/** @file Defines the one form in which any caller submits a task, and refuses whatever does not fit it. */

import { COMMAND_COLUMNS, columnsOf } from './notice-text.mjs';
import { redact } from './redact.mjs';
import { refuse } from './refusal.mjs';
import { RIGHT_NAMES, rightsProblem } from './rights.mjs';
import { KEYWORDS, isCheckable, validate } from './schema-check.mjs';
import { parseTaskId } from './task-identity.mjs';

/** The version of the request form. */
export const PROTOCOL = 1;

/** The largest task text, the largest context and the largest form of an answer, each in bytes of UTF-8. */
export const TEXT_LIMIT = 64 * 1024;

const SECONDS_LIMIT = 86_400;
const ATTEMPTS_LIMIT = 1000;
const ATTEMPT = Object.freeze({ type: 'integer', minimum: 1, maximum: ATTEMPTS_LIMIT });
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const LABEL_LIMIT = 100;
// WHY: work without the change that the caller asked for would only look like the task.
const OPTIONAL_RIGHTS = Object.freeze(RIGHT_NAMES.filter((name) => name !== 'write'));

/** The names of the prepared tasks. */
export const TEMPLATES = Object.freeze(['review', 'adversarial-review']);

/** Since when changes can count. */
export const SCOPES = Object.freeze(['auto', 'uncommitted', 'branch']);

// SAFETY: git gets the name as an argument, so it must not begin like an option.
const BASE = /^[\p{L}\p{N}_@][^\s\p{Cc}]{0,199}$/u;

/**
 * Tells whether a value can name a branch, a tag or a commit.
 *
 * @param {unknown} value - The value.
 * @returns {boolean} False for anything that git could read as an option.
 */
export const isBase = (value) => typeof value === 'string' && BASE.test(value);

const MOST_COMMANDS = 5;
// Everything that a screen shows as nothing or as a gap, but the plain space. The last one is the empty pattern of Braille, which counts as a sign.
const UNSEEN = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;

const hidesSecret = (text) => redact(text, null).text !== text;

const commandProblem = (line) => {
  if (line.trim() === '' || !line.isWellFormed() || UNSEEN.test(line)) return 'A command is empty or holds a character that nobody would see in its notice.';
  if (columnsOf(line) > COMMAND_COLUMNS) return `A command is longer than the ${COMMAND_COLUMNS} columns that a notice has for it. A longer one can be a script of the project.`;
  return hidesSecret(line) ? 'A command seems to hold a secret or a mail address.' : null;
};

/**
 * Finds the first reason why commands cannot be announced as they are.
 *
 * WHY: a notice names each command before anything starts, so one that it could only show in part is none.
 *
 * @param {readonly string[]} commands - The lines for the shell.
 * @returns {string | null} The reason without any text of a command, or null.
 */
export const commandsProblem = (commands) =>
  (commands.length > MOST_COMMANDS ? `A task runs at most ${MOST_COMMANDS} commands.` : commands.map((line) => commandProblem(line)).find((problem) => problem !== null) ?? null);

/** How a call names a task: by its id, and by the number of an attempt. */
export const TASK_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', description: 'The id of the task.' }, attempt: { ...ATTEMPT, description: 'The number of the attempt; the latest one by default.' } },
});

/** The request form as a JSON Schema. `rights`, `options` and `outputSchema` are checked by their own rules, because a schema cannot state them. */
export const REQUEST_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['protocol', 'text'],
  properties: {
    protocol: { type: 'integer', description: 'The version of this form, which is 1.' },
    task: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string' }, attempt: ATTEMPT },
      description: 'An id of your own choice makes a repeated request find the same task instead of starting it twice. Without one the plugin draws an id. A further attempt has the next number.',
    },
    text: { type: 'string', description: 'The task, delivered byte for byte. With a template it says what to look at in particular, and may be empty.' },
    template: { type: 'string', enum: TEMPLATES, description: 'A prepared task of the plugin. Both review what changed in the project and answer in one form with a verdict and findings; adversarial-review also questions the approach.' },
    changes: {
      type: 'object',
      additionalProperties: false,
      properties: { scope: { type: 'string', enum: SCOPES }, base: { type: 'string' } },
      description: 'Shows the agent what changed in the project, as a list and as a patch. uncommitted counts from the last commit; branch counts from where the current branch left the base, which is the default branch unless base names another branch, tag or commit; auto takes the first of the two that shows a change. A template asks for auto by itself.',
    },
    context: { type: 'string', description: 'Further text that belongs to the task. The agent gets it as a file of its own.' },
    workspace: { type: 'string', description: 'The name of the project, where the installation serves more than one. describe lists the names.' },
    rights: { type: 'object', description: 'What the task may do. A right that is not named is not granted. read and write list files like README.md, folders like src/, or ./ for the whole workspace; domains lists web hosts; commands, webSearch, connectors, subagents and extensions are true or false.' },
    commands: { type: 'array', items: { type: 'string' }, description: `At most ${MOST_COMMANDS} lines for the shell, such as npm test. The plugin runs them itself, one after the other, once the agent has given its answer, in a second copy of the approved files and without network. They need the right commands. The result holds their output and exit codes; the agent sees nothing of them.` },
    optional: { type: 'array', items: { type: 'string', enum: OPTIONAL_RIGHTS }, description: 'Rights without which the task still makes sense.' },
    require: { type: 'array', items: { type: 'string' }, description: 'Guarantees without which the task must not start.' },
    options: { type: 'object', description: 'Options of the backend, as describe lists them.' },
    outputSchema: { type: 'object', description: 'A JSON Schema that the answer must fit.' },
    limits: { type: 'object', additionalProperties: false, properties: { seconds: { type: 'integer', minimum: 1, maximum: SECONDS_LIMIT } } },
    labels: {
      type: 'object',
      additionalProperties: false,
      properties: { role: { type: 'string' }, client: { type: 'string' } },
      description: 'Names for display. They change no right.',
    },
    resume: { ...ATTEMPT, description: 'The earlier attempt of this task whose conversation goes on. Without it a new conversation begins.' },
  },
});

/**
 * A checked request. It says what the caller asks for; only `authorize` decides what the task gets.
 *
 * @typedef {object} TaskRequest
 * @property {{id: string | null, attempt: number}} task - The task, without an id when the caller named none, and the number of the attempt.
 * @property {string} text - The task text, unchanged.
 * @property {string | null} template - The prepared task that the caller names.
 * @property {{scope: string, base: string | null} | null} changes - Since when the changes of the project count that the agent is shown; null for none.
 * @property {string | null} context - The further text, unchanged.
 * @property {string | null} outputSchema - The form that the answer must fit, as JSON.
 * @property {string | null} workspace - The name of the project that the caller means.
 * @property {Partial<import('./rights.mjs').Rights>} asked - The rights that the caller named.
 * @property {readonly string[]} commands - The lines for the shell that run after the answer, unchanged.
 * @property {readonly string[]} optional - The rights that may be left out.
 * @property {readonly string[]} require - The demanded guarantees.
 * @property {Record<string, string>} options - The chosen options of the backend.
 * @property {{seconds?: number}} limits - The limits of the caller.
 * @property {{role?: string, client?: string}} labels - The names for display, with whatever looks like a secret masked.
 * @property {number | null} resume - The attempt whose conversation goes on.
 */

/**
 * The options of a backend: for each name the accepted values, or the form that a value must have.
 *
 * @typedef {Record<string, readonly string[] | RegExp>} Options
 */

const textProblem = (name, value) => {
  if (!value.isWellFormed()) return `${name} holds half of a character pair.`;
  return Buffer.byteLength(value) > TEXT_LIMIT ? `${name} is larger than ${TEXT_LIMIT} bytes.` : null;
};

const schemaProblem = (schema) =>
  (isCheckable(schema) ? textProblem('The form of the answer', JSON.stringify(schema)) : `The form of the answer cannot be checked here. Known keywords are: ${KEYWORDS.join(', ')}.`);

const taskProblem = ({ id, attempt = 1 }, resume) => {
  const parsed = id === undefined ? { ok: true } : parseTaskId(id);
  if (!parsed.ok) return parsed.reason;
  // WHY: the id stands in notices, reports and records, where nobody expects a secret.
  if (id !== undefined && hidesSecret(id)) return 'The task id seems to hold a secret.';
  if (id === undefined && attempt > 1) return 'A further attempt names the id of its task.';
  return resume === undefined || resume < attempt ? null : 'Only an earlier attempt of the same task can be resumed.';
};

const problemOf = ({ task = {}, text, template, changes, context = '', workspace, outputSchema, rights = {}, commands = [], require = [], labels = {}, resume }) => {
  const problem = taskProblem(task, resume);
  if (problem) return problem;
  if (template === undefined && text.trim() === '') return 'The task text is empty.';
  if (template !== undefined && outputSchema !== undefined) return 'A prepared task has a form of its answer already.';
  if (changes?.base !== undefined && !isBase(changes.base)) return 'The base is no name of a branch, a tag or a commit.';
  if (changes?.base !== undefined && changes.scope === 'uncommitted') return 'What is not committed counts from the last commit and has no other base.';
  if (workspace === '' || workspace?.includes('/')) return 'The workspace is the name of a project, not a path.';
  if (!require.every((name) => NAME.test(name))) return 'A demanded guarantee is no name.';
  if (!Object.values(labels).every((label) => label.length <= LABEL_LIMIT)) return `A label is longer than ${LABEL_LIMIT} characters.`;
  if (commands.length > 0 && rights.commands !== true) return 'The listed commands need the right commands.';
  return commandsProblem(commands) ?? textProblem('The task text', text) ?? textProblem('The context', context) ?? (outputSchema === undefined ? null : schemaProblem(outputSchema)) ?? rightsProblem(rights, { asked: true });
};

const isAccepted = (declared, value) => (declared instanceof RegExp ? typeof value === 'string' && declared.test(value) : declared.includes(value));

const optionProblem = (chosen, declared) => {
  const names = Object.keys(chosen);
  if (!names.every((name) => Object.hasOwn(declared, name))) return `Known options are: ${Object.keys(declared).join(', ') || 'none'}.`;
  const wrong = names.find((name) => !isAccepted(declared[name], chosen[name]) || hidesSecret(chosen[name]));
  return wrong === undefined ? null : `The option ${wrong} does not have this value here.`;
};

const isDeclared = (schema, segments) => {
  const [name, ...rest] = segments;
  if (name === undefined) return true;
  if (schema.items && /^\d+$/.test(name)) return isDeclared(schema.items, rest);
  return Object.hasOwn(schema.properties ?? {}, name) && isDeclared(schema.properties[name], rest);
};

// WHY: the name of an unknown field is text of the caller, and a reason must read as words of the plugin alone.
const shown = ({ path, message }) => {
  if (path === '') return `The request: ${message}`;
  return isDeclared(REQUEST_SCHEMA, path.slice(1).split('/')) ? `The field ${path}: ${message}` : 'The request has a field that this form does not know.';
};

const copied = (rights) => Object.freeze(Object.fromEntries(Object.entries(rights).map(([name, value]) => [name, Array.isArray(value) ? Object.freeze([...value]) : value])));

/**
 * Checks a raw request.
 *
 * @param {unknown} value - The request as it arrived.
 * @param {Options} declared - The options of the backend.
 * @returns {{ok: true, request: TaskRequest} | import('./refusal.mjs').Refusal} The checked request, or the refusal.
 */
export const parseRequest = (value, declared) => {
  if (Number.isInteger(value?.protocol) && value.protocol !== PROTOCOL) return refuse('unsupported_protocol', `This installation speaks protocol ${PROTOCOL}.`);
  const [fault] = validate(REQUEST_SCHEMA, value);
  if (fault) return refuse('invalid_request', shown(fault));
  const problem = problemOf(value);
  if (problem) return refuse('invalid_request', problem);
  const { task: { id = null, attempt = 1 } = {}, text, template = null, changes = template === null ? null : {}, context = null, workspace = null, outputSchema, rights = {}, commands = [], optional = [], require = [], options = {}, limits = {}, labels = {}, resume = null } = value;
  const optionFault = optionProblem(options, declared);
  if (optionFault) return refuse('unsupported_option', optionFault);
  return {
    ok: true,
    request: Object.freeze({
      task: Object.freeze({ id, attempt }),
      text,
      template,
      changes: changes === null ? null : Object.freeze({ scope: 'auto', base: null, ...changes }),
      context,
      outputSchema: outputSchema === undefined ? null : JSON.stringify(outputSchema),
      workspace,
      asked: copied(rights),
      commands: Object.freeze([...commands]),
      optional: Object.freeze([...optional]),
      require: Object.freeze([...require]),
      options: Object.freeze({ ...options }),
      limits: Object.freeze({ ...limits }),
      // WHY: a label is only shown, so a word in it that looks like a secret is masked and refuses nothing.
      labels: Object.freeze(Object.fromEntries(Object.entries(labels).map(([name, label]) => [name, redact(label, null).text]))),
      resume,
    }),
  };
};
