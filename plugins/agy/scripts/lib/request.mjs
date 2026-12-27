// SPDX-License-Identifier: Apache-2.0
/** @file Defines the one form in which any caller submits a task, and refuses whatever does not fit it. */

import { refuse } from './refusal.mjs';
import { RIGHT_NAMES, rightsProblem } from './rights.mjs';
import { validate } from './schema-check.mjs';
import { parseTaskId } from './task-identity.mjs';

/** The version of the request form. */
export const PROTOCOL = 1;

/** The largest task text, and the largest context, in bytes of UTF-8. */
export const TEXT_LIMIT = 64 * 1024;

const SECONDS_LIMIT = 86_400;
const ATTEMPTS_LIMIT = 1000;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const LABEL_LIMIT = 100;
// WHY: work without the change that the caller asked for would only look like the task.
const OPTIONAL_RIGHTS = Object.freeze(RIGHT_NAMES.filter((name) => name !== 'write'));

/** The request form as a JSON Schema. `rights` and `options` are checked by their own rules, because a schema cannot state them. */
export const REQUEST_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['protocol', 'task', 'text'],
  properties: {
    protocol: { type: 'integer', description: 'The version of this form.' },
    task: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string' }, attempt: { type: 'integer', minimum: 1, maximum: ATTEMPTS_LIMIT } },
    },
    requestId: { type: 'string', description: 'Names this request, so that it can be sent again without starting anything twice.' },
    text: { type: 'string', description: 'The task, delivered byte for byte.' },
    context: { type: 'string', description: 'Further text that belongs to the task.' },
    rights: { type: 'object', description: 'What the task may do. A right that is not named is not granted. read and write list files like README.md, folders like src/, or ./ for the whole workspace; domains lists web hosts; commands, webSearch, connectors, subagents and extensions are true or false.' },
    optional: { type: 'array', items: { type: 'string', enum: OPTIONAL_RIGHTS }, description: 'Rights without which the task still makes sense.' },
    require: { type: 'array', items: { type: 'string' }, description: 'Guarantees without which the task must not start.' },
    options: { type: 'object', description: 'Options that the backend declares.' },
    limits: { type: 'object', additionalProperties: false, properties: { seconds: { type: 'integer', minimum: 1, maximum: SECONDS_LIMIT } } },
    labels: {
      type: 'object',
      additionalProperties: false,
      properties: { role: { type: 'string' }, client: { type: 'string' } },
      description: 'Names for display. They change no right.',
    },
    resume: { type: 'object', additionalProperties: false, required: ['job'], properties: { job: { type: 'string' } } },
  },
});

/**
 * A checked request. It says what the caller asks for; only `authorize` decides what the task gets.
 *
 * @typedef {object} TaskRequest
 * @property {{id: string, attempt: number}} task - The task and the number of the attempt.
 * @property {string | null} requestId - The name of this request. It is no part of what is sealed.
 * @property {string} text - The task text, unchanged.
 * @property {string | null} context - The further text, unchanged.
 * @property {Partial<import('./rights.mjs').Rights>} asked - The rights that the caller named.
 * @property {readonly string[]} optional - The rights that may be left out.
 * @property {readonly string[]} require - The demanded guarantees.
 * @property {Record<string, string>} options - The chosen options of the backend.
 * @property {{seconds?: number}} limits - The limits of the caller.
 * @property {{role?: string, client?: string}} labels - The names for display.
 * @property {{job: string} | null} resume - The job whose conversation goes on.
 */

const textProblem = (name, value) => {
  if (!value.isWellFormed()) return `${name} holds half of a character pair.`;
  return Buffer.byteLength(value) > TEXT_LIMIT ? `${name} is larger than ${TEXT_LIMIT} bytes.` : null;
};

const problemOf = ({ task, requestId, text, context = '', rights = {}, require = [], labels = {}, resume }) => {
  const id = parseTaskId(task.id);
  if (!id.ok) return id.reason;
  if (requestId !== undefined && !parseTaskId(requestId).ok) return 'The request id does not have the form of a task id.';
  if (text.trim() === '') return 'The task text is empty.';
  if (resume && !parseTaskId(resume.job).ok) return 'The job to resume is no job id.';
  if (!require.every((name) => NAME.test(name))) return 'A demanded guarantee is no name.';
  if (!Object.values(labels).every((label) => label.length <= LABEL_LIMIT)) return `A label is longer than ${LABEL_LIMIT} characters.`;
  return textProblem('The task text', text) ?? textProblem('The context', context) ?? rightsProblem(rights, { asked: true });
};

const optionProblem = (chosen, declared) => {
  const names = Object.keys(chosen);
  if (!names.every((name) => Object.hasOwn(declared, name))) return `Known options are: ${Object.keys(declared).join(', ') || 'none'}.`;
  const wrong = names.find((name) => !declared[name].includes(chosen[name]));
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
 * @param {Record<string, readonly string[]>} declared - The options of the backend, each with its accepted values.
 * @returns {{ok: true, request: TaskRequest} | import('./refusal.mjs').Refusal} The checked request, or the refusal.
 */
export const parseRequest = (value, declared) => {
  if (Number.isInteger(value?.protocol) && value.protocol !== PROTOCOL) return refuse('unsupported_protocol', `This installation speaks protocol ${PROTOCOL}.`);
  const [fault] = validate(REQUEST_SCHEMA, value);
  if (fault) return refuse('invalid_request', shown(fault));
  const problem = problemOf(value);
  if (problem) return refuse('invalid_request', problem);
  const { task, requestId = null, text, context = null, rights = {}, optional = [], require = [], options = {}, limits = {}, labels = {}, resume = null } = value;
  const optionFault = optionProblem(options, declared);
  if (optionFault) return refuse('unsupported_option', optionFault);
  return {
    ok: true,
    request: Object.freeze({
      task: Object.freeze({ id: task.id, attempt: task.attempt ?? 1 }),
      requestId,
      text,
      context,
      asked: copied(rights),
      optional: Object.freeze([...optional]),
      require: Object.freeze([...require]),
      options: Object.freeze({ ...options }),
      limits: Object.freeze({ ...limits }),
      labels: Object.freeze({ ...labels }),
      resume: resume && Object.freeze({ job: resume.job }),
    }),
  };
};
