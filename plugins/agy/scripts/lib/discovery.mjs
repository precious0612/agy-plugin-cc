// SPDX-License-Identifier: Apache-2.0
/** @file Tells any caller what this installation is and can do. The answer rests on facts that were there before the question, and it grants nothing. */

import { GUARANTEES, UNSUPPORTED, abilitiesFor, optionsFor } from './abilities.mjs';
import { PARTS, partsAfter } from './diagnosis.mjs';
import { PROTOCOL, TEXT_LIMIT } from './request.mjs';
import { HANDSHAKE_VERSIONS, REQUEST_VERSION } from './mcp-rule.mjs';
import { QUESTION } from './notice-channels.mjs';
import { KEYWORDS } from './schema-check.mjs';

/**
 * What the component knows since its start. Nothing in it comes from a request.
 *
 * @typedef {object} ServerSituation
 * @property {string[]} args - The start arguments, from which another program of the component can find the same installation.
 * @property {string} version - The version of the plugin.
 * @property {{ok: true, instance: import('./instance.mjs').Instance} | import('./refusal.mjs').Refusal} binding - The installation, or why there is none.
 * @property {string[]} workspaces - The workspaces that the installation or its host named.
 * @property {{client: string | null, surface: string}} host - The program that started the component as its host, and where it shows its output.
 * @property {boolean} isGuarded - Whether no other program can load code into this one.
 * @property {'en' | 'zh'} language - The language of the notices.
 * @property {string[]} channels - The ways of showing a notice that were observed to work there.
 * @property {{platform: string, arch: string}} system - The system.
 * @property {{ok: true, provider: string, limits: string[]} | import('./confine.mjs').ConfinementRefusal} confinement - The tool that confines a program here, or why there is none.
 * @property {Record<string, object>} sizes - The limits of sizes and counts.
 */

const CONFINEMENT_LIMITS = Object.freeze({
  process_environments_readable: 'A confined program can read the start arguments and the environment of other programs of the same user.',
});

const installationOf = ({ binding, workspaces }) => {
  if (!binding.ok) return { bound: false, code: binding.code, reason: binding.reason, remedy: binding.remedy };
  const { kind, id, caller, limits, policy, verdictKeys } = binding.instance;
  return { bound: true, kind, id, caller, workspaces: workspaces.map((path) => path.slice(path.lastIndexOf('/') + 1)), limits, policyIsProtected: policy.trusted, verdictDemanded: verdictKeys !== null };
};

/**
 * Describes the confinement of this system as far as a look can tell.
 *
 * @param {ServerSituation['confinement']} confinement - What was found.
 * @returns {object} The tool with its known limits, not tested, or the reason why nothing can start.
 */
export const confinementOf = (confinement) => (confinement.ok
  ? { status: 'NOT_RUN', provider: confinement.provider, note: 'The tool is there. Whether it holds is tested right before each start.', limits: confinement.limits.map((limit) => CONFINEMENT_LIMITS[limit]) }
  : { status: 'BLOCKED', code: confinement.code, reason: confinement.reason });

/**
 * Describes how a notice reaches the user of this host.
 *
 * @param {ServerSituation} situation - The facts since the start.
 * @returns {object} The known ways, or the reason why nothing can start interactively from here.
 */
export const noticeOf = ({ channels }) => (channels.length > 0
  ? { channels, promise: 'A notice is sent where the user can see it before the action starts. Nobody can tell whether it was read.' }
  : { channels, promise: 'No way to show a notice was observed on this host, so nothing that needs one starts from here.' });

const approvalOn = ({ channels }) => (channels.includes(QUESTION)
  ? { isPossible: true, promise: 'This host asks the user about every call of approve. No other text, field or program counts as an approval.' }
  : { isPossible: false, promise: 'Nobody can be asked on this host, so what needs an approval does not start from here.' });

/**
 * Describes the installation.
 *
 * @param {ServerSituation} situation - The facts since the start.
 * @param {readonly {name: string, effect: string}[]} operations - The operations that exist.
 * @returns {{ok: true} & Record<string, unknown>} The description. No later call accepts any part of it as a right.
 */
export const describe = (situation, operations) => {
  const { version, binding, host, system, confinement, sizes } = situation;
  return {
    ok: true,
    plugin: { name: 'agy', version },
    protocol: { request: PROTOCOL, transport: [REQUEST_VERSION, ...HANDSHAKE_VERSIONS] },
    grants: 'nothing',
    installation: installationOf(situation),
    host: { ...host, isGuarded: situation.isGuarded, notice: noticeOf(situation), approval: approvalOn(situation) },
    system: { ...system, confinement: confinementOf(confinement) },
    backend: {
      name: 'agy',
      status: 'NOT_RUN',
      note: 'Nothing was started to answer this. What agy declares comes from version 1.6.4. A small task shows how each part stands here; its report names them.',
      parts: partsAfter({ place: null, reached: 'nothing' }).map((one, index) => ({ ...one, about: PARTS[index].about })),
    },
    operations: operations.map(({ name, effect }) => ({ name, effect })),
    abilities: abilitiesFor({ instance: binding.ok ? binding.instance : null, system, isConfinable: confinement.ok }),
    options: optionsFor(),
    outputSchema: { keywords: KEYWORDS, note: 'The field outputSchema of a request demands an answer of this form.' },
    events: 'A call with a progress token gets the notice before a start as a progress message.',
    guarantees: GUARANTEES,
    unsupported: UNSUPPORTED,
    sizes: { textBytes: TEXT_LIMIT, contextBytes: TEXT_LIMIT, ...sizes },
  };
};
