// SPDX-License-Identifier: Apache-2.0
/** @file Decides what a checked request may do: never more than any single limit allows, and never by what its text says. */

import { inOrder } from './canonical.mjs';
import { refuse } from './refusal.mjs';
import { NO_RIGHTS, RIGHT_NAMES, exceeding, meetRights, pathCovers, rightsProblem } from './rights.mjs';

/**
 * What surrounds a request. The component collects it from places that the request cannot write.
 *
 * @typedef {object} Circumstances
 * @property {Record<'installation' | 'caller' | 'remembered' | 'parent', import('./rights.mjs').Rights | null>} limits - The limit of the installation, of the caller, of what the installation once declared, and of a parent task. Only the last two may be null, which states that there is none.
 * @property {string} hostMode - The permission mode of the host; `none` for a caller without modes, and `asked` for a host that lets a change through only after a person confirmed that very call.
 * @property {{confined: boolean, rights: import('./rights.mjs').Rights, guarantees: string[]}} backend - What the backend can do here and which guarantees something enforces.
 * @property {{rights: import('./rights.mjs').Rights, named: readonly string[]} | null} predecessor - The recorded rights of the attempt that the request resumes, and the files and folders that it named.
 * @property {{trusted: boolean, standing: import('./rights.mjs').Rights, narrower: boolean}} policy - Whether the policy of the installation is protected, which rights it grants without a question, and whether it accepts less than asked.
 */

/**
 * The decision on a request that may go on.
 *
 * @typedef {object} Decision
 * @property {true} ok - Marks the decision.
 * @property {import('./rights.mjs').Rights} effective - What the task may do.
 * @property {string[]} named - The files and folders that the request itself named for reading, as far as the task may read them, without the whole workspace; for a resumed one that names none, those of the earlier attempt. They grant nothing more; they only tell which files are wanted although git ignores them.
 * @property {string[]} omitted - The rights that the task gets less of than asked or inherited.
 * @property {string[]} needsApproval - The rights that a person must approve before the start.
 */

// WHY: only these modes let the host's user change files; a mode that this version does not know counts as one that does not.
const CHANGING_MODES = Object.freeze(['none', 'asked', 'default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']);
// WHY: a connector or a hook of the workspace can change things as well, and nothing proves yet that a subagent keeps to the mode.
const CHANGING_RIGHTS = Object.freeze(['write', 'commands', 'connectors', 'subagents', 'extensions']);
const APPROVED_RIGHTS = Object.freeze([...CHANGING_RIGHTS, 'webSearch']);
// The rights that bring material into a conversation. Commands and subagents bring none of their own, because they see only what the task itself may read.
const CONTENT_RIGHTS = Object.freeze(['read', 'domains', 'webSearch', 'connectors', 'extensions']);
const NO_CHANGES = Object.freeze(Object.fromEntries(CHANGING_RIGHTS.map((name) => [name, NO_RIGHTS[name]])));

const ALWAYS_LIMITED_BY = Object.freeze(['installation', 'caller']);
const MAYBE_LIMITED_BY = Object.freeze(['remembered', 'parent']);
const LIMIT_NAMES = Object.freeze([...ALWAYS_LIMITED_BY, ...MAYBE_LIMITED_BY]);

const modeTerm = (hostMode, wish) => ({
  name: hostMode === 'plan' ? 'plan mode of the host' : 'mode of the host, which this version does not know,',
  rights: { ...wish, ...NO_CHANGES },
  code: 'plan_mode',
});

// Every limit with the code of its refusal. The mode of the host comes last, because leaving it would not help where another limit refuses too.
const termsOf = (request, wish, { limits, hostMode, backend, predecessor }) => [
  ...LIMIT_NAMES.filter((name) => limits[name] !== null).map((name) => ({ name: `limit of the ${name}`, rights: limits[name], code: 'right_not_granted' })),
  { name: 'backend', rights: backend.rights, code: 'capability_unavailable' },
  ...(request.resume ? [{ name: 'earlier task', rights: predecessor.rights, code: 'resume_widens' }] : []),
  ...(CHANGING_MODES.includes(hostMode) ? [] : [modeTerm(hostMode, wish)]),
];

const limitProblem = (limits, name) => {
  const limit = limits?.[name];
  if (limit === null && MAYBE_LIMITED_BY.includes(name)) return null;
  return limit === null || limit === undefined ? 'it is missing' : rightsProblem(limit);
};

const unusable = (request, { limits, backend, predecessor }) => {
  if (backend?.confined !== true) return refuse('confinement_unavailable', 'The agent could not be confined on this system, so it does not start.');
  const unknown = LIMIT_NAMES.find((name) => limitProblem(limits, name) !== null);
  if (unknown) return refuse('limit_unknown', `The limit of the ${unknown} cannot be used: ${limitProblem(limits, unknown)}.`);
  if (rightsProblem(backend.rights) !== null || !Array.isArray(backend.guarantees)) return refuse('limit_unknown', 'The abilities of the backend are not completely known.');
  if (request.resume && (rightsProblem(predecessor?.rights) !== null || !Array.isArray(predecessor.named))) return refuse('resume_unavailable', 'The rights of the earlier task are not known.');
  const missing = request.require.findIndex((name) => !backend.guarantees.includes(name));
  return missing === -1 ? null : refuse('capability_unavailable', `Nothing here enforces demand ${missing + 1}. Enforced are: ${backend.guarantees.join(', ') || 'none'}.`);
};

// WHY: the effective rights are kept in their shortest form, in which `./` swallows every other entry. What the caller named beside it would be lost there.
const namedIn = ({ read = [] }, effective) => {
  const wanted = read.filter((entry) => entry !== './' && effective.read.some((outer) => pathCovers(outer, entry)));
  return inOrder(wanted);
};

const standingRights = (policy) => (policy?.trusted === true && rightsProblem(policy.standing) === null ? policy.standing : NO_RIGHTS);

/**
 * Names the rights that a person must approve before a start.
 *
 * @param {import('./rights.mjs').Rights} rights - What a task may do.
 * @param {Circumstances['policy']} policy - The policy of the installation.
 * @returns {string[]} The rights that the policy does not already grant.
 */
export const approvalNeededFor = (rights, policy) => exceeding(rights, standingRights(policy)).filter((right) => APPROVED_RIGHTS.includes(right));

/**
 * Decides what a request may do.
 *
 * The effective rights are the wish of the caller combined with every limit. A right that goes
 * beyond a limit refuses the request, except where the caller named it optional and a protected
 * policy accepts less, or where the caller only inherited it from the earlier task.
 *
 * @param {import('./request.mjs').TaskRequest} request - The checked request.
 * @param {Circumstances} circumstances - What surrounds it.
 * @returns {Decision | import('./refusal.mjs').Refusal} The decision, or the refusal.
 */
export const authorize = (request, circumstances) => {
  const refusal = unusable(request, circumstances);
  if (refusal) return refusal;
  const { predecessor, policy } = circumstances;
  const wish = { ...(request.resume ? predecessor.rights : NO_RIGHTS), ...request.asked };
  const terms = termsOf(request, wish, circumstances).map((term) => ({ ...term, exceeded: exceeding(wish, term.rights) }));
  const over = RIGHT_NAMES.flatMap((right) => {
    const limit = terms.find(({ exceeded }) => exceeded.includes(right));
    return limit ? [{ right, limit }] : [];
  });
  const mayShrink = (right) => !Object.hasOwn(request.asked, right) || (policy?.trusted === true && policy.narrower === true && request.optional.includes(right));
  const blocked = over.find(({ right }) => !mayShrink(right));
  if (blocked) return refuse(blocked.limit.code, `The ${blocked.limit.name} does not allow the right ${blocked.right} as asked.`);
  const effective = terms.reduce((rights, term) => meetRights(rights, term.rights), wish);
  // WHY: two long lists can combine into one that no later step accepts, for example as the limit of a resume.
  const problem = rightsProblem(effective);
  if (problem) return refuse('right_not_granted', `The combination of all limits cannot be used: ${problem}.`);
  if (request.resume && exceeding(predecessor.rights, effective).some((right) => CONTENT_RIGHTS.includes(right))) {
    return refuse('resume_outdated', 'The earlier conversation may hold material beyond the rights of this task.');
  }
  const named = request.resume && !Object.hasOwn(request.asked, 'read') ? predecessor.named : namedIn(request.asked, effective);
  // WHY: a named file is read although git ignores it, so naming one more would show the conversation something that it was not allowed before.
  if (request.resume && named.some((entry) => !predecessor.named.some((outer) => pathCovers(outer, entry)))) {
    return refuse('resume_widens', 'The request names a file or folder that the earlier attempt did not name.', 'Start a new conversation for it.');
  }
  return Object.freeze({ ok: true, effective, named: Object.freeze(named), omitted: Object.freeze(over.map(({ right }) => right)), needsApproval: Object.freeze(approvalNeededFor(effective, policy)) });
};
