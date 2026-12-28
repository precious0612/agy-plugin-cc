// SPDX-License-Identifier: Apache-2.0
/** @file Lists what a task could do through this plugin: whether that is built, under which conditions, within which limits, and where it was shown to work. */

import { approvalNeededFor } from './authorize.mjs';

/**
 * One observation with the real parts, or a limit. It counts only for the kind of system that it names: the platform and, where one is given, the processor.
 *
 * @typedef {{platform: string | null, arch?: string, on: string, text: string}} Finding
 */

/**
 * One ability.
 *
 * @typedef {object} Ability
 * @property {string} name - The name; the name of a right where the ability belongs to one.
 * @property {boolean} built - Whether a task can use it through this version of the plugin.
 * @property {string[]} tools - The tools of the agent that belong to it.
 * @property {string[]} conditions - What must hold at the start.
 * @property {Finding[]} limits - What it cannot do or does not promise.
 * @property {Finding[]} proof - Where it was shown to work, and how.
 * @property {string[]} untested - What nobody has shown yet.
 */

const MAC = Object.freeze({ platform: 'darwin', arch: 'arm64', on: 'macOS 27 on arm64 with agy 1.6.4' });
const shown = (text) => Object.freeze({ ...MAC, text });
const everywhere = (text) => Object.freeze({ platform: null, on: 'every system', text });

const CONFINED = 'The confinement passes its self-check right before the start.';
const SIGNED_IN = 'agy is signed in once to the folder that the plugin keeps for it.';
const APPROVED = 'A person approves it, or a protected policy of the installation allows it.';
const NO_PAUSE = 'agy cannot hold such a step until it was announced, so it stays off.';

const ability = (name, { built = false, tools = [], conditions = [], limits = [], proof = [], untested = [] }) => Object.freeze({
  name,
  built,
  tools: Object.freeze(tools),
  conditions: Object.freeze([CONFINED, SIGNED_IN, ...conditions]),
  limits: Object.freeze(limits),
  proof: Object.freeze(proof),
  untested: Object.freeze(untested),
});

/** @type {readonly Ability[]} */
export const ABILITIES = Object.freeze([
  ability('text', {
    built: true,
    limits: [everywhere('agy reaches its model service without a limit on the address.')],
    proof: [shown('agy answered inside the confinement, also after its sign-in had run out.')],
  }),
  ability('read', {
    built: true,
    tools: ['read_file'],
    limits: [everywhere('A task sees a copy of the approved files. Secrets, links, what git ignores and what your own rules of agy deny or ask about stay out; an ignored file comes in when the request names it.')],
    proof: [shown('agy read a file that it was given, and the folders of the user stayed out of reach.')],
  }),
  ability('write', {
    built: true,
    tools: ['edit_file', 'write_file'],
    conditions: ['A protected policy of the installation allows it. An operation with which a person approves it is not built yet.'],
    limits: [
      everywhere('A task changes only its copy, and the changes are kept as one sealed set. An operation that brings them into the project is not built yet.'),
      everywhere('agy names no tool that deletes or renames a file.'),
    ],
    untested: ['A real agy that changes files.'],
  }),
  ability('domains', {
    tools: ['read_url_content'],
    conditions: ['agy gives the model its page reader in a run without a terminal.'],
    limits: [everywhere('No version of agy up to 1.6.4 meets that condition (issue 1353 of its repository), so no task can open a web page yet.')],
    untested: ['A page with a real agy.'],
  }),
  // WHY: no tool of the agent belongs to it, because the plugin runs the listed commands itself.
  ability('commands', {
    built: true,
    conditions: ['A protected policy of the installation allows it. An operation with which a person approves it is not built yet.'],
    limits: [
      everywhere('Only the commands that the request lists run, each once, after agy has given its answer. agy itself runs none and sees nothing of them.'),
      everywhere('A command works in a second copy of the approved files. It gets no network, no home folder and no credentials, and besides the system only the tool folders that the administrator names.'),
    ],
    untested: ['Commands that a running agy asks for.'],
  }),
  ability('webSearch', { tools: ['search_web'], conditions: [APPROVED], limits: [everywhere(NO_PAUSE)] }),
  ability('connectors', { conditions: [APPROVED], limits: [everywhere(NO_PAUSE)] }),
  ability('subagents', { tools: ['invoke_subagent'], conditions: [APPROVED], limits: [everywhere(NO_PAUSE)] }),
  ability('extensions', {
    conditions: [APPROVED],
    limits: [everywhere('Hooks, plugins and skills of a project run with everything that the task may do.')],
    untested: ['An approved extension inside the confinement.'],
  }),
  ability('resume', {
    built: true,
    limits: [everywhere('A conversation goes on only inside its own task and with its own project, with no more rights than it had and only while everything that it was offered is still open.')],
    untested: ['A second turn of a conversation inside the confinement.', 'A conversation that goes on in another folder than the one where it began.'],
  }),
]);

/**
 * The options of agy that a request can choose, each with its values or with the form of a value.
 *
 * @type {import('./request.mjs').Options}
 */
export const OPTIONS = Object.freeze({
  model: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
  effort: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
});

const OPTION_NOTES = Object.freeze({
  model: 'A name as the command `agy models` lists it. Without one agy decides.',
  effort: 'Which values a model takes is a matter of agy. Without one agy decides.',
});

/**
 * Describes the options for a caller.
 *
 * @returns {{name: string, values: readonly string[] | null, note: string}[]} The options; without values where only the form of a value is known here.
 */
export const optionsFor = () => Object.entries(OPTIONS).map(([name, accepted]) => ({ name, values: Array.isArray(accepted) ? accepted : null, note: OPTION_NOTES[name] }));

/** What the plugin enforces for every task, so that a request can demand it. */
export const GUARANTEES = Object.freeze(['confined', 'private_view']);

/** What no task gets here, whatever a request or an installation allows. */
export const UNSUPPORTED = Object.freeze([
  'A task that changes the project directly instead of its copy.',
  'A command with network access.',
  'A limit on web addresses that the system enforces.',
  'A system on which no confinement is known, Windows among them.',
]);

/** The rights that a task can use at most, once the plugin has built all abilities. */
export const BACKEND_RIGHTS = Object.freeze({ read: Object.freeze(['./']), write: Object.freeze(['./']), domains: Object.freeze([]), commands: true, webSearch: false, connectors: false, subagents: false, extensions: false });

const authorized = (name, instance) => {
  if (instance === null) return 'unknown';
  const right = instance.limits[name];
  if (right === undefined) return 'yes';
  if (right === false || right.length === 0) return 'no';
  return approvalNeededFor(instance.limits, instance.policy).includes(name) ? 'after_approval' : 'yes';
};

/**
 * Describes every ability for one installation on one system.
 *
 * @param {{instance: import('./instance.mjs').Instance | null, system: {platform: string, arch: string}, isConfinable: boolean, abilities?: readonly Ability[]}} here - The installation, or null without one; the system, and whether it has the tool that confines a program.
 * @returns {object[]} For each ability four separate facts: `declared` by the backend, `available` through the plugin on this system, `authorized` by the installation, and `verified` on this kind of system, which needs a confinement here. Limits of other systems are left out; a proof from another one is marked.
 */
export const abilitiesFor = ({ instance, system, isConfinable, abilities = ABILITIES }) => {
  const isHere = ({ platform, arch = system.arch }) => platform === system.platform && arch === system.arch;
  return abilities.map(({ name, built, conditions, limits, proof, untested }) => ({
    name,
    declared: true,
    available: built && isConfinable,
    authorized: authorized(name, instance),
    verified: isConfinable && proof.some(isHere),
    conditions,
    limits: limits.filter((finding) => finding.platform === null || isHere(finding)).map(({ text }) => text),
    proof: proof.map((finding) => ({ on: finding.on, shown: finding.text, countsHere: isHere(finding) })),
    untested: [...(proof.some(isHere) ? [] : ['Nobody has shown it on this kind of system with a real agy.']), ...untested],
  }));
};
