// SPDX-License-Identifier: Apache-2.0
/** @file Seals an authorized request into the one form that every later step refers to by its digest. */

import { digestOf, textDigest } from './canonical.mjs';
import { PROTOCOL } from './request.mjs';
import { RIGHT_NAMES, rightsProblem } from './rights.mjs';
import { parseTaskId, taskKey } from './task-identity.mjs';

/**
 * A sealed request. It holds no text of the task, only its size and digest.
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
 * @property {string[]} omitted - The rights that the task gets less of than asked or inherited.
 * @property {string[]} needsApproval - The rights that a person must approve.
 * @property {string[]} require - The guarantees without which the task must not start.
 * @property {Record<string, string>} options - The options of the backend.
 * @property {{seconds?: number}} limits - The limits of the caller.
 * @property {{job: string} | null} resume - The job whose conversation goes on.
 * @property {{text: InputPart, context: InputPart | null}} input - What the backend will receive.
 * @property {string} digest - The digest over all other fields.
 */

/** @typedef {{sha256: string, bytes: number}} InputPart */

const partOf = (text) => ({ sha256: textDigest(text), bytes: Buffer.byteLength(text) });

/**
 * Seals an authorized request.
 *
 * @param {{instance: string, caller: string, workspace: string}} origin - Who submits from where, as the installation has checked it.
 * @param {import('./request.mjs').TaskRequest} request - The checked request.
 * @param {import('./authorize.mjs').Decision} decision - The decision on exactly this request.
 * @returns {Readonly<SealedForm>} The sealed form.
 */
export const seal = ({ instance, caller, workspace }, request, { effective, named, omitted, needsApproval }) => {
  const content = {
    protocol: PROTOCOL,
    operation: 'task',
    instance,
    caller,
    workspace,
    task: { id: request.task.id, key: taskKey({ instance, caller, id: request.task.id }), attempt: request.task.attempt },
    effective,
    named,
    omitted,
    needsApproval,
    require: request.require,
    options: request.options,
    limits: request.limits,
    resume: request.resume,
    input: { text: partOf(request.text), context: request.context === null ? null : partOf(request.context) },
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
  omitted: isNames,
  needsApproval: isNames,
  require: (value) => Array.isArray(value) && value.every(isText),
  options: (value) => isPlain(value) && Object.values(value).every(isText),
  limits: (value) => isPlain(value) && Object.entries(value).every(([name, seconds]) => name === 'seconds' && Number.isSafeInteger(seconds)),
  resume: (value) => value === null || (isPlain(value) && Object.keys(value).length === 1 && isText(value.job)),
  input: (value) => isPlain(value) && Object.keys(value).length === 2 && isPart(value.text) && (value.context === null || isPart(value.context)),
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
  isPlain(value) && Object.keys(value).length === Object.keys(FORM_FIELDS).length && Object.entries(FORM_FIELDS).every(([name, fits]) => fits(value[name])) && isTaskOf(value) && isIntact(value);

/**
 * Names the version of the content and of the rights, to which an independent verdict is bound.
 *
 * The content is all that shapes the answer: the texts, the conversation that goes on and the
 * options. Task and attempt are no part of it, so a verdict also covers a repeated attempt.
 *
 * @param {SealedForm} form - The form.
 * @returns {{version: string, scope: string}} The two digests.
 */
export const versionOf = ({ input, resume, options, effective, named }) => ({ version: digestOf({ input, resume, options }), scope: digestOf({ effective, named }) });
