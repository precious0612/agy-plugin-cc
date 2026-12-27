// SPDX-License-Identifier: Apache-2.0
/** @file Seals an authorized request into the one form that every later step refers to by its digest. */

import { digestOf, textDigest } from './canonical.mjs';
import { PROTOCOL, SCOPES, TEMPLATES, commandsProblem, isBase } from './request.mjs';
import { RIGHT_NAMES, rightsProblem } from './rights.mjs';
import { parseTaskId, taskKey } from './task-identity.mjs';

/**
 * A sealed request. It holds no text of the task, only its size and digest. The commands stand in it word for word, as the notice shows them.
 *
 * @typedef {object} SealedForm
 * @property {number} protocol - The version of the request form.
 * @property {'task'} operation - What was authorized. An approval of a task never covers an import, a release or a transfer.
 * @property {string} instance - The binding of the installation.
 * @property {string} caller - Who submitted.
 * @property {string} workspace - The workspace that the paths refer to.
 * @property {{id: string, key: string, attempt: number}} task - The task, its local key and the attempt.
 * @property {import('./rights.mjs').Rights} effective - What the task may do.
 * @property {string[]} named - The files and folders that the request itself named for reading, without the whole workspace. Only these are read although git ignores them.
 * @property {readonly string[]} commands - The lines for the shell that run after the answer; none without the right to them.
 * @property {string[]} omitted - The rights that the task gets less of than asked or inherited.
 * @property {string[]} needsApproval - The rights that a person must approve.
 * @property {string[]} require - The guarantees without which the task must not start.
 * @property {Record<string, string>} options - The options of the backend.
 * @property {{seconds?: number}} limits - The limits of the caller.
 * @property {{attempt: number, conversation: string} | null} resume - The earlier attempt whose conversation goes on, and the id that agy gave to it.
 * @property {string | null} template - The prepared task of the plugin from which the text comes.
 * @property {{scope: string, base: string | null} | null} changes - Since when the changes of the project count that the agent is shown; null for none.
 * @property {{text: InputPart, context: InputPart | null, outputSchema: InputPart | null}} input - What the backend will receive.
 * @property {string} digest - The digest over all other fields.
 */

/** @typedef {{sha256: string, bytes: number}} InputPart */

const INPUTS = Object.freeze(['text', 'context', 'outputSchema']);

const partOf = (text) => (text === null ? null : { sha256: textDigest(text), bytes: Buffer.byteLength(text) });

/**
 * Tells whether a value is an id of a conversation that can be handed to agy as an argument.
 *
 * @param {unknown} value - The value.
 * @returns {boolean} False for anything that could be read as an option or as a path.
 */
export const isConversation = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

/**
 * Seals an authorized request.
 *
 * @param {{instance: string, caller: string, workspace: string}} origin - Who submits from where, as the installation has checked it.
 * @param {import('./request.mjs').TaskRequest} request - The checked request.
 * @param {import('./authorize.mjs').Decision} decision - The decision on exactly this request.
 * @param {string | null} [conversation] - The id of the conversation that goes on, for a request that resumes one.
 * @returns {Readonly<SealedForm>} The sealed form.
 */
export const seal = ({ instance, caller, workspace }, request, { effective, named, omitted, needsApproval }, conversation = null) => {
  const content = {
    protocol: PROTOCOL,
    operation: 'task',
    instance,
    caller,
    workspace,
    task: { id: request.task.id, key: taskKey({ instance, caller, id: request.task.id }), attempt: request.task.attempt },
    effective,
    named,
    commands: effective.commands ? request.commands : [],
    omitted,
    needsApproval,
    require: request.require,
    options: request.options,
    limits: request.limits,
    resume: request.resume === null ? null : { attempt: request.resume, conversation },
    template: request.template,
    changes: request.changes,
    input: Object.fromEntries(INPUTS.map((name) => [name, partOf(request[name])])),
  };
  return Object.freeze({ ...content, digest: digestOf(content) });
};

/**
 * Tells whether a sealed form still is what was sealed.
 *
 * @param {SealedForm} form - The form.
 * @returns {boolean} False after any change of any field.
 */
export const isIntact = ({ digest, ...content }) => digestOf(content) === digest;

const isText = (value) => typeof value === 'string';
const isTexts = (value) => Array.isArray(value) && value.every(isText);
const isNames = (value) => Array.isArray(value) && value.every((name) => RIGHT_NAMES.includes(name));
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPart = (value) => isPlain(value) && Object.keys(value).length === 2 && isText(value.sha256) && /^[0-9a-f]{64}$/.test(value.sha256) && Number.isSafeInteger(value.bytes) && value.bytes >= 0;
const isTaskOf = ({ instance, caller, task }) =>
  isPlain(task) && Object.keys(task).length === 3 && parseTaskId(task.id).ok && Number.isSafeInteger(task.attempt) && task.attempt >= 1 && task.key === taskKey({ instance, caller, id: task.id });

const FORM_FIELDS = Object.freeze({
  protocol: (value) => value === PROTOCOL,
  operation: (value) => value === 'task',
  instance: isText,
  caller: isText,
  workspace: isText,
  task: isPlain,
  effective: (value) => rightsProblem(value) === null,
  named: (value) => rightsProblem({ read: value }, { asked: true }) === null && !value.includes('./'),
  commands: (value) => isTexts(value) && commandsProblem(value) === null,
  omitted: isNames,
  needsApproval: isNames,
  require: isTexts,
  options: (value) => isPlain(value) && Object.values(value).every(isText),
  limits: (value) => isPlain(value) && Object.entries(value).every(([name, seconds]) => name === 'seconds' && Number.isSafeInteger(seconds)),
  resume: (value) => value === null || (isPlain(value) && Object.keys(value).length === 2 && Number.isSafeInteger(value.attempt) && value.attempt >= 1 && isConversation(value.conversation)),
  template: (value) => value === null || TEMPLATES.includes(value),
  changes: (value) => value === null || (isPlain(value) && Object.keys(value).length === 2 && SCOPES.includes(value.scope) && (value.base === null || isBase(value.base))),
  input: (value) => isPlain(value) && Object.keys(value).length === INPUTS.length && isPart(value.text) && INPUTS.every((name) => value[name] === null || isPart(value[name])),
  digest: isText,
});

/**
 * Tells whether a value that was read from a file is a whole sealed form.
 *
 * It says nothing about who sealed it: whoever can write the file can also compute a digest.
 *
 * @param {unknown} value - The value.
 * @returns {boolean} False for a missing, additional or unfit field, a foreign key of the task or a wrong digest.
 */
export const isSealedForm = (value) =>
  isPlain(value) && Object.keys(value).length === Object.keys(FORM_FIELDS).length && Object.entries(FORM_FIELDS).every(([name, fits]) => fits(value[name])) && isTaskOf(value) && (value.resume === null || value.resume.attempt < value.task.attempt) && (value.commands.length === 0 || value.effective.commands) && isIntact(value);

/**
 * Tells whether texts are exactly the ones that were sealed.
 *
 * @param {SealedForm} form - The sealed form.
 * @param {{text: string, context: string | null, outputSchema: string | null}} texts - The texts.
 * @returns {boolean} False for another, a missing or an additional text, and for one with half of a character pair, which would change on its way.
 */
export const areSealed = ({ input }, texts) =>
  isPlain(texts) && Object.keys(texts).length === INPUTS.length && INPUTS.every((name) => {
    const [text, sealed] = [texts[name], input[name]];
    if (sealed === null || typeof text !== 'string') return text === sealed;
    return text.isWellFormed() && Buffer.byteLength(text) === sealed.bytes && textDigest(text) === sealed.sha256;
  });

/**
 * Names the version of the content and of the rights, to which an independent verdict is bound.
 *
 * The content is all that shapes the result: the texts, the changes that are shown, the conversation
 * that goes on, the commands and the options. Task and attempt are no part of it, so a verdict also
 * covers a repeated attempt.
 *
 * @param {SealedForm} form - The form.
 * @returns {{version: string, scope: string}} The two digests.
 */
export const versionOf = ({ input, changes, resume, commands, options, effective, named }) => ({ version: digestOf({ input, changes, resume, commands, options }), scope: digestOf({ effective, named }) });
