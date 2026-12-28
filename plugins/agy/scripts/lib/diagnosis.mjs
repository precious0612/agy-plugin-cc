// SPDX-License-Identifier: Apache-2.0
/** @file Says for each code of an end or a refusal where it happened, and how the parts of agy stand after that. */

/**
 * Where something ended.
 *
 * @typedef {object} Place
 * @property {string} stage - The stage, in the words of `PARTS` for a part of agy.
 * @property {'caller' | 'component' | 'agy'} actor - Who carried out the operation.
 * @property {string} resource - What it needed.
 * @property {string} operation - What it wanted to do with it.
 */

const at = (stage, actor, resource, operation, ...codes) => ({ place: Object.freeze({ stage, actor, resource, operation }), codes });

const AGY_FOLDER = 'the folder that the plugin keeps for agy';

const PLACES = [
  at('request', 'component', 'the request', 'check', 'invalid_request', 'unsupported_protocol', 'unsupported_option', 'request_conflict', 'request_changed', 'task_unknown', 'task_busy', 'already_answered', 'already_released', 'start_expired'),
  at('installation', 'component', 'the installation and its limits', 'check', 'instance_unbound', 'instance_mismatch', 'limit_unknown', 'right_not_granted', 'capability_unavailable', 'plan_mode', 'approval_required'),
  at('verdict', 'component', 'the independent verdict', 'check', 'precondition_missing', 'precondition_untrusted', 'precondition_expired', 'precondition_mismatch', 'precondition_failed'),
  at('conversation', 'component', 'the earlier conversation', 'read', 'resume_unavailable', 'resume_widens', 'resume_outdated'),
  at('cancel', 'caller', 'the task', 'cancel', 'cancelled', 'cancel_requested'),
  at('notice', 'component', 'the channel to the user', 'show', 'notice_missing'),
  at('records', 'component', 'the data folder of the plugin', 'write', 'state_unavailable', 'quota_exceeded', 'record_conflict', 'object_unproven', 'not_recorded', 'answer_not_kept'),
  at('records', 'component', 'the records of the task', 'read', 'state_integrity_unproven', 'records_lost', 'folder_lost', 'proof_failed', 'proof_missing'),
  at('supervisor', 'component', 'the program that watches the run', 'start', 'start_failed'),
  at('supervisor', 'component', 'the program that watches the run', 'work', 'supervisor_error', 'end_unknown'),
  at('project', 'component', 'the files of the project', 'copy', 'view_unavailable', 'view_incomplete', 'view_too_large', 'source_unsettled'),
  at('import', 'component', 'the changes of the run', 'take over', 'changes_too_large', 'changes_unimportable', 'changeset_altered', 'project_moved', 'import_unsupported', 'import_stopped'),
  at('isolation', 'component', 'the confinement of the system', 'prove', 'confinement_unavailable'),
  at('program', 'component', 'the program of agy', 'find', 'agy_missing'),
  at('program', 'component', 'the program of agy', 'start', 'version_unknown', 'version_too_old', 'binary_changed', 'agy_start_failed'),
  at('folder', 'component', AGY_FOLDER, 'read', 'sign_in_needed'),
  at('folder', 'component', AGY_FOLDER, 'write', 'agy_folder_unavailable'),
  at('rules', 'agy', 'its rules and settings', 'read', 'rights_unconfirmed'),
  at('session', 'agy', 'its session folder', 'write', 'session_denied'),
  at('session', 'agy', 'its session folder', 'read', 'conversation_not_found'),
  at('loopback', 'agy', 'a local connection of this machine', 'listen', 'sandbox_blocked'),
  at('sign_in', 'agy', 'its sign-in', 'use', 'auth_required'),
  at('service', 'component', 'the proxy to the model service', 'check', 'proxy_unusable'),
  at('service', 'agy', 'the model service', 'connect', 'network_error'),
  at('account', 'agy', 'the account of the user', 'use', 'quota_exhausted', 'credit_exhausted', 'rate_limited'),
  at('run', 'agy', 'the task', 'begin', 'startup_timeout', 'usage_error'),
  at('run', 'agy', 'the task', 'work', 'timeout', 'stalled', 'output_limit', 'foreign_step', 'interrupted', 'agent_error', 'incomplete_run', 'soft_denied', 'schema_invalid', 'no_answer'),
];

const BY_CODE = new Map(PLACES.flatMap(({ place, codes }) => codes.map((code) => [code, place])));

/**
 * Finds where a code belongs.
 *
 * @param {string | null | undefined} code - The code of an end or a refusal.
 * @returns {Place | null} The place, or null for no code and for one that names no failure.
 */
export const placeOf = (code) => BY_CODE.get(code) ?? null;

/**
 * How far agy came in an attempt: it was not started, it was asked for its version, it gave one that
 * fits, it listed exactly the rules, it was started for the task, it confirmed the text, the model
 * answered.
 *
 * @typedef {'nothing' | 'question' | 'version' | 'rules' | 'task' | 'text' | 'answer'} Reached
 */

/** @type {readonly Reached[]} */
const REACHED = Object.freeze(['nothing', 'question', 'version', 'rules', 'task', 'text', 'answer']);

/**
 * Tells whether every program of agy is known to have ended.
 *
 * WHY: only a run for the task is watched so closely that its end is proven. A question to agy ends
 * with a kill of its process group, and a program that had left the group would go unseen.
 *
 * @param {{state: string, reached?: Reached, writers?: 'stopped' | 'unproven'}} report - What became of a run.
 * @returns {boolean} True also when agy was never started.
 */
export const hasAgentEnded = ({ state, reached = 'nothing', writers }) => (state === 'ran' ? writers === 'stopped' : reached === 'nothing');

/** What agy needs, in the order in which a start comes to it. Each part is `tried` from one point of an attempt on and `proven` from another one. */
export const PARTS = Object.freeze([
  { part: 'program', tried: 'question', proven: 'version', about: 'The program of agy, from version 1.6.1 on.' },
  { part: 'folder', tried: 'version', proven: 'rules', about: 'The folder that the plugin keeps for agy, with fixed settings and the one sign-in of the user. The usual folder of agy is neither read nor changed.' },
  { part: 'rules', tried: 'version', proven: 'rules', about: 'The rules and settings as agy itself puts them together. They must be exactly the ones of the task.' },
  { part: 'session', tried: 'task', proven: 'text', about: 'The folder of the conversation. During a run agy writes only there and in the temporary folder of the run.' },
  { part: 'loopback', tried: 'task', proven: 'text', about: 'A connection of agy with itself on this machine.' },
  { part: 'sign_in', tried: 'task', proven: 'answer', about: 'The sign-in, as the model service takes it.' },
  { part: 'service', tried: 'task', proven: 'answer', about: 'The way over the network to the model service.' },
]);

/**
 * Tells how each part of agy stands.
 *
 * A part failed when the end names it, and behind that part nobody looked. It passed when agy came
 * as far as proves it. When agy came or can have come only as far as tries it, nobody knows.
 *
 * @param {object} evidence - What an attempt showed.
 * @param {Place | null} evidence.place - Where it ended, if something failed.
 * @param {Reached} evidence.reached - How far agy came for certain.
 * @param {Reached} [evidence.upTo] - How far it can have come.
 * @returns {{part: string, state: 'PASSED' | 'FAILED' | 'INCONCLUSIVE' | 'NOT_RUN'}[]} The parts in their order.
 */
export const partsAfter = ({ place, reached, upTo = reached }) => {
  const isAt = (point, wanted) => REACHED.indexOf(point) >= REACHED.indexOf(wanted);
  const end = PARTS.findIndex(({ part }) => part === place?.stage);
  return PARTS.map(({ part, tried, proven }, index) => {
    if (index === end) return { part, state: 'FAILED' };
    if (isAt(reached, proven)) return { part, state: 'PASSED' };
    return { part, state: isAt(upTo, tried) && (end === -1 || index < end) ? 'INCONCLUSIVE' : 'NOT_RUN' };
  });
};
