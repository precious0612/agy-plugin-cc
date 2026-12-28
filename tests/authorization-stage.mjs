// SPDX-License-Identifier: Apache-2.0
/** @file Builds requests, circumstances, record chains and signed verdicts for the tests of the authorization core. */

import { generateKeyPairSync, sign } from 'node:crypto';
import { authorize } from '../plugins/agy/scripts/lib/authorize.mjs';
import { canonicalJson } from '../plugins/agy/scripts/lib/canonical.mjs';
import { headOf } from '../plugins/agy/scripts/lib/record-chain.mjs';
import { parseRequest } from '../plugins/agy/scripts/lib/request.mjs';
import { NO_RIGHTS } from '../plugins/agy/scripts/lib/rights.mjs';
import { seal, versionOf } from '../plugins/agy/scripts/lib/submission.mjs';

/** Every right, as an installation without limits of its own would grant it. */
export const ALL_RIGHTS = Object.freeze({
  read: Object.freeze(['./']), write: Object.freeze(['./']), domains: Object.freeze(['*.example.org', 'docs.example.com']),
  commands: true, webSearch: true, connectors: true, subagents: true, extensions: true,
});

/** The options that the stand-in backend declares. */
export const OPTIONS = Object.freeze({ model: Object.freeze(['model-a', 'model-b']), effort: Object.freeze(['low', 'high']) });

/** The time of every test, in milliseconds. */
export const NOW = 1_800_000_000_000;

/**
 * Builds a raw request as a caller would send it.
 *
 * @param {object} [fields] - The fields that differ from a plain text task.
 * @returns {object} The raw request.
 */
export const rawRequest = (fields = {}) => ({ protocol: 1, task: { id: 'task-1' }, text: 'Summarize this text.', ...fields });

/**
 * Parses a request that must be valid.
 *
 * @param {object} [fields] - The fields that differ from a plain text task.
 * @returns {object} The parsed request.
 */
export const requestOf = (fields) => {
  const parsed = parseRequest(rawRequest(fields), OPTIONS);
  if (!parsed.ok) throw new Error(`the request of the test is refused: ${parsed.code}, ${parsed.reason}`);
  return parsed.request;
};

/**
 * Builds the four named limits, all of them wide open.
 *
 * @param {object} [fields] - The limits that differ.
 * @returns {object} The limits.
 */
export const limitsOf = (fields = {}) => ({ installation: ALL_RIGHTS, caller: ALL_RIGHTS, remembered: null, parent: null, ...fields });

/**
 * Builds the circumstances of a call without any limit; each test narrows them.
 *
 * @param {object} [fields] - The fields that differ.
 * @returns {object} The circumstances.
 */
export const circumstances = (fields = {}) => ({
  limits: limitsOf(),
  hostMode: 'default',
  backend: { confined: true, rights: ALL_RIGHTS, guarantees: ['confined'] },
  predecessor: null,
  policy: { trusted: true, standing: NO_RIGHTS, narrower: false },
  ...fields,
});

/** Who submits, from where: the parts that the binding of the installation supplies. */
export const ORIGIN = Object.freeze({ instance: 'instance-a', caller: 'caller-a', workspace: 'workspace-a' });

/**
 * Seals a request that must be authorized.
 *
 * @param {object} [fields] - The fields of the request.
 * @param {object} [around] - The fields of the circumstances.
 * @returns {object} The sealed form.
 */
export const sealedOf = (fields, around) => {
  const request = requestOf(fields);
  const decision = authorize(request, circumstances(around));
  if (!decision.ok) throw new Error(`the request of the test is not authorized: ${decision.code}, ${decision.reason}`);
  return seal(ORIGIN, request, decision, request.resume === null ? null : 'conversation-1');
};

/**
 * Links records as their writer does, which keeps in its memory the head and which records are its own.
 *
 * @param {object[]} records - The records.
 * @param {number[]} [trusted] - The places of the records of the writer; all by default.
 * @returns {{head: string, records: object[], trusted: Set<number>}} The chain.
 */
export const chainOf = (records, trusted = Array.from(records.keys())) => ({ head: headOf(records), records, trusted: new Set(trusted) });

/**
 * Builds the record of a start.
 *
 * @param {object} form - The sealed form.
 * @param {object} [fields] - The fields that differ.
 * @returns {object} The record.
 */
export const startOf = (form, fields = {}) => ({ kind: 'release', form: form.digest, task: form.task.key, attempt: form.task.attempt, action: 'run', at: NOW - 1, ...fields });

/**
 * Builds the record of a cancel.
 *
 * @param {object} form - The sealed form.
 * @param {object} [fields] - The fields that differ.
 * @returns {object} The record.
 */
export const cancelOf = (form, fields = {}) => ({ kind: 'cancel', form: form.digest, task: form.task.key, attempt: form.task.attempt, at: NOW - 1, ...fields });

/**
 * The channels of a stand-in host. The first shows a notice at once and as long as anybody needs it; the second shows it for one second; the third can fail to show it.
 *
 * WHY: the core must work with any host, so its tests use none of the real ones.
 */
export const CHANNELS = Object.freeze({
  lasting: Object.freeze({ level: 'channel_emitted', wasGiven: () => true, isCurrent: () => true }),
  brief: Object.freeze({ level: 'channel_emitted', wasGiven: () => true, isCurrent: ({ at }, moment) => moment - at <= 1000 }),
  unsure: Object.freeze({ level: 'host_receipt', wasGiven: ({ evidence }) => evidence.shown === 1, isCurrent: ({ evidence }) => evidence.shown === 1 }),
});

/**
 * Builds a notice that was complete two seconds ago and still counts.
 *
 * @param {object} form - The sealed form.
 * @param {object} [fields] - The fields that differ.
 * @returns {object} The record.
 */
export const noticeFor = (form, fields = {}) => ({ kind: 'notice', form: form.digest, action: 'run', channel: 'lasting', at: NOW - 2000, evidence: {}, ...fields });

/**
 * Builds an approval of a sealed form that was given after the notice.
 *
 * @param {object} form - The sealed form.
 * @param {object} [fields] - The fields that differ.
 * @returns {object} The record.
 */
export const approvalOf = (form, fields = {}) => ({ kind: 'approval', form: form.digest, action: 'run', source: 'native_prompt', at: NOW - 1000, ...fields });

/**
 * Builds what counts at the moment of a start, as the installation and the component supply it.
 *
 * @param {object} [fields] - The parts that differ.
 * @returns {object} The moment.
 */
export const momentOf = (fields = {}) => ({ now: NOW, channels: CHANNELS, approvalMs: 600_000, verdict: null, verdictKeys: null, ...fields });

/**
 * Creates a signer of verdicts.
 *
 * @returns {{publicKey: string, verdictOn: (form: object, fields?: object) => {payload: object, signature: string}}} The key that an installation would name, and the signer.
 */
export const signer = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signed = (payload) => ({ payload, signature: sign(null, Buffer.from(canonicalJson(payload)), privateKey).toString('base64') });
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
    verdictOn: (form, fields = {}) => signed({ result: 'passed', operation: form.operation, target: form.workspace, ...versionOf(form), issuedAt: NOW - 60_000, expiresAt: NOW + 60_000, ...fields }),
  };
};
