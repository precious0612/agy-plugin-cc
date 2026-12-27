// SPDX-License-Identifier: Apache-2.0
/** @file Defines the one message with which the server hands the right to start over to a supervisor, and decides whether that right still holds when it is used. */

import { textDigest } from './canonical.mjs';
import { refuse } from './refusal.mjs';
import { exceeding, meetRights } from './rights.mjs';
import { isSealedForm } from './submission.mjs';

const VERSION = 1;

/** The most bytes of a grant. The largest request in its longest form stays below it. */
export const GRANT_BYTES = 4 * 1024 * 1024;

/** How long the right to start holds after the server claimed it, in milliseconds. A supervisor uses it at once; whatever takes longer has gone wrong. */
export const CLAIM_MS = 60_000;

/**
 * The program of the agent, as it was found without starting it.
 *
 * @typedef {object} AgentProgram
 * @property {string} path - The file that decides about its identity.
 * @property {string} command - The file that is started.
 * @property {string[]} prefix - The arguments that come first.
 * @property {{size: number, mtimeMs: number, dev: number, ino: number}} identity - What tells this file from a replaced one.
 */

/**
 * The right to start one attempt, with everything that the supervisor needs. It exists in the memory of the two programs and in the pipe between them, and nowhere else.
 *
 * @typedef {object} Grant
 * @property {number} version - The version of this form.
 * @property {string[]} args - The start arguments of the server, which name the installation.
 * @property {import('./submission.mjs').SealedForm} form - The sealed form.
 * @property {string} text - The task text, exactly as it was submitted.
 * @property {AgentProgram} program - The program.
 * @property {import('./journal.mjs').Memory} memory - What the server remembers of the journal. The last record of it is the claim.
 */

const isWhole = (value) => Number.isSafeInteger(value) && value >= 0;
const isTexts = (value) => Array.isArray(value) && value.every((text) => typeof text === 'string');
const hasFields = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === Object.keys(fields).length && Object.entries(fields).every(([name, fits]) => fits(value[name]));
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

const IDENTITY = Object.freeze({ size: isNumber, mtimeMs: isNumber, dev: isNumber, ino: isNumber });
const PROGRAM = Object.freeze({ path: (value) => typeof value === 'string', command: (value) => typeof value === 'string', prefix: isTexts, identity: (value) => hasFields(value, IDENTITY) });
const MEMORY = Object.freeze({ count: (value) => isWhole(value) && value > 0, head: (value) => /^[0-9a-f]{64}$/.test(value) });
const FIELDS = Object.freeze({
  version: (value) => value === VERSION,
  args: isTexts,
  form: isSealedForm,
  text: (value) => typeof value === 'string',
  program: (value) => hasFields(value, PROGRAM),
  memory: (value) => hasFields(value, MEMORY),
});

/**
 * Tells whether a text is exactly the one that was sealed.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {string} text - The text.
 * @returns {boolean} False for another text, and for one with half of a character pair, which would change on its way.
 */
export const isSealedText = ({ input }, text) => text.isWellFormed() && Buffer.byteLength(text) === input.text.bytes && textDigest(text) === input.text.sha256;

/**
 * Writes a grant as one line.
 *
 * @param {Omit<Grant, 'version'>} content - The parts.
 * @returns {string} The line with its end, which tells a complete message from one that was cut.
 */
export const writeGrant = (content) => `${JSON.stringify({ version: VERSION, ...content })}\n`;

const parsed = (bytes) => {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return null;
  }
};

/**
 * Reads a grant.
 *
 * @param {Buffer} bytes - Everything that came through the pipe.
 * @returns {Readonly<Grant> | null} The grant, or null for a message that is incomplete, has another form or holds another text than the sealed one.
 */
export const readGrant = (bytes) => {
  const isOneLine = bytes.length <= GRANT_BYTES && bytes.indexOf(0x0a) === bytes.length - 1;
  const grant = isOneLine ? parsed(bytes) : null;
  return hasFields(grant, FIELDS) && isSealedText(grant.form, grant.text) ? Object.freeze(grant) : null;
};

const reach = ({ limits }, remembered) => (remembered === null ? limits : meetRights(limits, remembered));

/**
 * Decides whether a claimed start still agrees with the installation as it is now.
 *
 * The server asks this before it claims, and the supervisor asks it again before it does anything,
 * because the installation can change between the two.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {object} present - What the program found out by itself, not from the grant.
 * @param {import('./instance.mjs').Instance} present.instance - The installation.
 * @param {string} present.binding - The digest that names the installation at its place.
 * @param {string[]} present.workspaces - The workspaces that it serves.
 * @param {import('./rights.mjs').Rights | null} present.remembered - The limits that it declared before.
 * @returns {import('./refusal.mjs').Refusal | null} The refusal, or null when everything still agrees.
 */
export const presentProblem = (form, { instance, binding, workspaces, remembered }) => {
  if (form.instance !== binding || form.caller !== instance.caller) return refuse('instance_mismatch', 'The request was prepared for another installation or caller.', 'Prepare the request again.');
  if (form.workspace !== '' && !workspaces.includes(form.workspace)) return refuse('instance_mismatch', 'The installation does not serve the workspace of the request any more.', 'Prepare the request again.');
  const [over] = exceeding(form.effective, reach(instance, remembered));
  return over === undefined ? null : refuse('right_not_granted', `The installation does not allow the right ${over} any more as it was granted.`, 'Prepare the request again.');
};

/**
 * Tells whether a claim is too old to be used.
 *
 * @param {number} claimedAt - The time of the claim in milliseconds.
 * @param {number} now - The present time in milliseconds.
 * @returns {boolean} True after a minute, and for a claim from the future.
 */
export const isStale = (claimedAt, now) => now - claimedAt > CLAIM_MS || claimedAt > now;
