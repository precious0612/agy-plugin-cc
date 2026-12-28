// SPDX-License-Identifier: Apache-2.0
/** @file Works out what a request would get here, up to the sealed form, and what stands against its start. It writes nothing and starts nothing, so a check and a start judge alike. */

import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import process from 'node:process';
import { BACKEND_RIGHTS, GUARANTEES, OPTIONS } from './abilities.mjs';
import { attemptProblem, conversationFor } from './attempt-rule.mjs';
import { authorize } from './authorize.mjs';
import { readyFor } from './job-start.mjs';
import { asksAPerson, channelsOf } from './notice-channels.mjs';
import { basisOf, mayUse, wasStartedHere } from './record-trust.mjs';
import { refuse } from './refusal.mjs';
import { rememberedLimits } from './remembered-limits.mjs';
import { parseRequest } from './request.mjs';
import { lookAtState } from './state-root.mjs';
import { seal } from './submission.mjs';
import { leftBy } from './task-answer.mjs';
import { taskKey } from './task-identity.mjs';
import { preparedFrom } from './templates.mjs';
import { closedToAgents } from './user-rules.mjs';
import { isClosedBy } from './view-rule.mjs';

/**
 * What a request would get.
 *
 * @typedef {object} Plan
 * @property {import('./refusal.mjs').Refusal | null} refusal - What stands against a start, or null.
 * @property {import('./request.mjs').TaskRequest} [request] - The checked request, with the whole text of a prepared task; none when it does not have the form.
 * @property {{ok: true, state: import('./state-root.mjs').OpenState} | import('./refusal.mjs').Refusal} [found] - The state folder, or why it cannot be used.
 * @property {import('./submission.mjs').SealedForm | null} [form] - The sealed form, or null when the request is not authorized.
 * @property {boolean} [isStarted] - Whether exactly this request was started before, so that nothing starts again.
 */

const DRAWN_BYTES = 8;

/**
 * Finds the project folder that a request means.
 *
 * @returns {{ok: true, path: string} | import('./refusal.mjs').Refusal} The folder as the installation names it, an empty text when the request needs none, or the refusal.
 */
const workspaceFor = ({ workspace, asked }, workspaces) => {
  if (workspace !== null) {
    const [path, other] = workspaces.filter((one) => basename(one) === workspace);
    if (path === undefined) return refuse('right_not_granted', 'The installation serves no project of this name.', 'Use a name that describe lists, or add the project to the installation.');
    return other === undefined ? { ok: true, path } : refuse('invalid_request', 'The installation serves several projects of this name.', 'Use an installation of its own for each of them.');
  }
  const needsOne = ['read', 'write'].some((right) => asked[right]?.length > 0);
  if (workspaces.length > 1 && needsOne) return refuse('invalid_request', `The installation serves ${workspaces.length} projects, and the request names none.`, 'Name the project in the field workspace.');
  return { ok: true, path: workspaces.length === 1 ? workspaces[0] : '' };
};

/**
 * Finds the conversation that a request goes on with, and the project that it works on.
 *
 * WHY: what a conversation has seen stays in it. So a resumed one stays with its project, and what it saw there is judged by the rules that hold for that project now.
 *
 * @returns {{ok: true, workspace: string, from: import('./submission.mjs').SealedForm | null, conversation: string | null} | import('./refusal.mjs').Refusal} The project folder, and for a resumed conversation the earlier attempt and the id that agy gave to it; or the refusal.
 */
const originOf = (request, workspaces, state, look, env) => {
  if (request.resume === null) {
    const project = workspaceFor(request, workspaces);
    return project.ok ? { ok: true, workspace: project.path, from: null, conversation: null } : project;
  }
  const from = look.view.forms.find(({ task }) => task.attempt === request.resume);
  if (from === undefined) return refuse('resume_unavailable', 'This task has no such attempt.');
  const { workspace } = from;
  if (request.workspace !== null && request.workspace !== basename(workspace)) return refuse('resume_widens', 'A conversation stays with the project in which it began.', 'Start a new conversation for the other project.');
  if (workspace !== '' && !workspaces.includes(workspace)) return refuse('resume_unavailable', 'The installation does not serve the project of this conversation any more.');
  const rules = workspace === '' ? { ok: true, closed: [] } : closedToAgents(env.HOME ?? homedir(), workspace);
  if (!rules.ok) return rules;
  const leftOf = (attempt) => leftBy(state, look.view, attempt);
  const goesOn = conversationFor(look, { attempt: request.task.attempt, resume: request.resume }, leftOf, isClosedBy(rules.closed));
  return goesOn.ok ? { ok: true, workspace, from, conversation: goesOn.conversation } : goesOn;
};

// WHY: no host tells its mode to a server. So it counts as one that nobody knows, and allows nothing that changes something. Where a person confirms each such call, a hook of the plugin keeps plan mode out.
const modeOf = ({ binding, host }) => {
  if (binding.instance.kind !== 'host') return 'none';
  return asksAPerson(host) ? 'asked' : 'unknown';
};

const decisionOn = (request, situation, remembered, from) => {
  const { binding, confinement } = situation;
  const { limits, policy } = binding.instance;
  return authorize(request, {
    limits: { installation: limits, caller: limits, remembered, parent: null },
    hostMode: modeOf(situation),
    backend: { confined: confinement.ok, rights: BACKEND_RIGHTS, guarantees: GUARANTEES },
    predecessor: from === null ? null : { rights: from.effective, named: from.named },
    policy,
  });
};

// WHY: the records tell what the earlier attempt was allowed to change. Whoever could have changed them could give the next one more.
const unprovenWrite = ({ resume }, { effective }, { look, state, now }) => {
  if (resume === null || effective.write.length === 0) return null;
  const use = mayUse('resume_write', basisOf({ look, held: wasStartedHere(look, resume) || null, protectedSince: state.protectedSince, user: process.getuid(), now: now() }));
  return use.ok ? null : use;
};

// What nobody could give at this place. Without this look, the user would see the notice of a start that is refused right after it.
const withoutAnswer = ({ needsApproval }, channels, host) => {
  if (Object.keys(channels).length === 0) return refuse('notice_missing', 'No verified channel can show a notice on this host.', 'Start it from a host on which such a channel was observed to work.');
  if (needsApproval.length === 0 || asksAPerson(host)) return null;
  return refuse('approval_required', `A person must approve: ${needsApproval.join(', ')}. Nobody can be asked on this host.`, 'Submit without it, submit it from a terminal of Claude Code, or have the administrator allow it in the field standing of an instance file that only the administrator can change.');
};

/**
 * Works out what a request would get.
 *
 * @param {import('./discovery.mjs').ServerSituation} situation - The facts since the start of the component.
 * @param {{request: unknown, verdict?: import('./precondition.mjs').Verdict | null}} input - The request as it arrived, and the independent verdict where the installation demands one.
 * @param {object} port - The connections to the outside.
 * @param {Record<string, string | undefined>} port.env - The environment.
 * @param {() => number} port.now - The clock in milliseconds.
 * @param {(state: import('./state-root.mjs').OpenState, key: string) => import('./journal.mjs').Journal} port.journalOf - Gives the journal that this program keeps open for a task.
 * @param {Readonly<Record<string, import('./notice-channels.mjs').NoticeChannel>>} [port.channels] - The channels through which a notice counts.
 * @returns {Plan} The plan, as far as it could be worked out.
 */
export const planTask = (situation, { request: raw, verdict = null }, { env, now, journalOf, channels = channelsOf(situation.host) }) => {
  const parsed = parseRequest(raw, OPTIONS);
  if (!parsed.ok) return { refusal: parsed };
  const { template, text } = parsed.request;
  const request = template === null ? parsed.request : { ...parsed.request, ...preparedFrom(template, text) };
  const { binding, workspaces } = situation;
  const found = binding.ok ? lookAtState(binding.instance, { workspaces }) : binding;
  const against = (refusal, form = null) => ({ refusal, request, found, form, isStarted: false });
  if (!found.ok) return against(found);
  const { state } = found;
  const { instance } = binding;

  const remembered = rememberedLimits(state, instance);
  if (!remembered.ok) return against(remembered);
  const id = request.task.id ?? `task-${randomBytes(DRAWN_BYTES).toString('hex')}`;
  const look = journalOf(state, taskKey({ instance: state.instance, caller: instance.caller, id })).look();
  if (!look.ok) return against(look);
  const origin = originOf(request, workspaces, state, look, env);
  if (!origin.ok) return against(origin);
  const { workspace, from, conversation } = origin;
  const decision = decisionOn(request, situation, remembered.limits, from);
  const obstacle = decision.ok ? unprovenWrite(request, decision, { look, state, now }) : decision;
  if (obstacle) return against(obstacle);

  const form = seal({ instance: state.instance, caller: instance.caller, workspace }, { ...request, task: { ...request.task, id } }, decision, conversation);
  const { attempt } = form.task;
  const isKnown = look.view.forms.some(({ digest }) => digest === form.digest);
  // What was started before needs no check any more: the same request only gives the task as it stands.
  if (isKnown && look.view.runs.some((run) => run.attempt === attempt)) return { ...against(null, form), isStarted: true };
  if (look.view.cancelled.includes(attempt)) return against(refuse('cancelled', 'This attempt was cancelled.'), form);
  const problem = isKnown ? null : attemptProblem(look, form);
  if (problem) return against(problem, form);
  const ready = readyFor(form, { situation, state, verdict, env, moment: now() });
  if (!ready.ok) return against(ready, form);
  return against(withoutAnswer(form, channels, situation.host), form);
};
