// SPDX-License-Identifier: Apache-2.0
/** @file Lists the operations that a caller has, with their closed forms, and carries them out. */

import { describe } from './discovery.mjs';
import { refuse } from './refusal.mjs';
import { REQUEST_SCHEMA } from './request.mjs';
import { validate } from './schema-check.mjs';
import { checkSubmission } from './submission-check.mjs';

/**
 * One operation.
 *
 * @typedef {object} Operation
 * @property {string} name - The name of the tool.
 * @property {string} title - The name for a person.
 * @property {string} description - What it does, for the model of the caller.
 * @property {'none'} effect - What it changes.
 * @property {object} inputSchema - The closed form of its input.
 * @property {(situation: import('./discovery.mjs').ServerSituation, input: any) => {ok: boolean}} carryOut - Does the work.
 */

const NO_INPUT = Object.freeze({ type: 'object', additionalProperties: false });

/** @type {readonly Operation[]} */
const OPERATIONS = Object.freeze([
  {
    name: 'describe',
    title: 'Describe this installation',
    description: 'Tells what this installation of the agy plugin can do, under which conditions, within which limits and what was proven. It needs no task, starts nothing and grants nothing.',
    effect: 'none',
    inputSchema: NO_INPUT,
    carryOut: (situation) => describe(situation, OPERATIONS),
  },
  {
    name: 'check',
    title: 'Check a request',
    description: 'Tells what a request would get here and what is missing, before it is submitted. It sends no text to agy, starts nothing and writes nothing.',
    effect: 'none',
    inputSchema: Object.freeze({ type: 'object', additionalProperties: false, required: ['request'], properties: { request: REQUEST_SCHEMA } }),
    carryOut: (situation, { request }) => checkSubmission(situation, request),
  },
]);

/** The operations as the Model Context Protocol describes a tool. */
export const TOOLS = Object.freeze(OPERATIONS.map(({ name, title, description, effect, inputSchema }) => {
  const isHarmless = effect === 'none';
  return Object.freeze({ name, title, description, inputSchema, annotations: { readOnlyHint: isHarmless, destructiveHint: !isHarmless, idempotentHint: isHarmless, openWorldHint: !isHarmless } });
}));

// WHY: the form of a request is checked by the core, whose reasons are more exact and repeat no name that the caller invented.
const formOf = ({ inputSchema }) => (inputSchema.properties ? { ...inputSchema, properties: Object.fromEntries(Object.keys(inputSchema.properties).map((name) => [name, {}])) } : inputSchema);

/**
 * Carries out an operation.
 *
 * @param {import('./discovery.mjs').ServerSituation} situation - The facts since the start of the component.
 * @param {string} name - The name of an operation that exists.
 * @param {unknown} input - The input of the caller.
 * @returns {{ok: boolean}} The answer, or the refusal of an input that does not have the form.
 */
export const operate = (situation, name, input) => {
  const operation = OPERATIONS.find((one) => one.name === name);
  if (validate(formOf(operation), input).length > 0) {
    const fields = Object.keys(operation.inputSchema.properties ?? {});
    return refuse('invalid_request', fields.length > 0 ? `This operation takes exactly: ${fields.join(', ')}.` : 'This operation takes no input.');
  }
  return operation.carryOut(situation, input);
};
