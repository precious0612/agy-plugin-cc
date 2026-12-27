// SPDX-License-Identifier: Apache-2.0
/** @file Works out what a request would get here, up to the sealed form, and what stands against its start. It writes nothing and starts nothing, so a check and a start judge alike. */

import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { BACKEND_RIGHTS, GUARANTEES, OPTIONS } from './abilities.mjs';
import { attemptProblem, conversationFor } from './attempt-rule.mjs';
import { authorize } from './authorize.mjs';
import { readyFor } from './job-start.mjs';
import { channelsOf } from './notice-channels.mjs';
import { refuse } from './refusal.mjs';
import { rememberedLimits } from './remembered-limits.mjs';
import { parseRequest } from './request.mjs';
import { lookAtState } from './state-root.mjs';
import { seal } from './submission.mjs';
import { leftBy } from './task-answer.mjs';
import { taskKey } from './task-identity.mjs';
import { closedToAgents } from './user-rules.mjs';
import { isClosedBy } from './view-rule.mjs';

/**
 * What a request would get.
 *
 * @typedef {object} Plan
 * @property {import('./refusal.mjs').Refusal | null} refusal - What stands against a start, or null.
 * @property {import('./request.mjs').TaskRequest} [request] - The checked request; none when it does not have the form.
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

const NEW_CONVERSATION = Object.freeze({ ok: true, conversation: null, rights: null });

const earlierConversation = (request, workspace, state, look, env) => {
  if (request.resume === null) return NEW_CONVERSATION;
  const rules = workspace === '' ? { ok: true, closed: [] } : closedToAgents(env.HOME ?? homedir(), workspace);
  if (!rules.ok) return rules;
  const answerOf = (attempt) => leftBy(state, look.view, attempt).content;
  return conversationFor(look, { attempt: request.task.attempt, resume: request.resume }, answerOf, isClosedBy(rules.closed));
};

const decisionOn = (request, { binding, confinement }, remembered, earlier) => {
  const { kind, limits, policy } = binding.instance;
  return authorize(request, {
    limits: { installation: limits, caller: limits, remembered, parent: null },
    hostMode: kind === 'host' ? 'default' : 'none',
    backend: { confined: confinement.ok, rights: BACKEND_RIGHTS, guarantees: GUARANTEES },
    predecessor: earlier.rights === null ? null : { rights: earlier.rights },
    policy,
  });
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
  const { request } = parsed;
  const { binding, workspaces } = situation;
  const found = binding.ok ? lookAtState(binding.instance, { workspaces }) : binding;
  const against = (refusal, form = null) => ({ refusal, request, found, form, isStarted: false });
  if (!found.ok) return against(found);
  const { state } = found;
  const { instance } = binding;

  const workspace = workspaceFor(request, workspaces);
  if (!workspace.ok) return against(workspace);
  const remembered = rememberedLimits(state, instance);
  if (!remembered.ok) return against(remembered);
  const id = request.task.id ?? `task-${randomBytes(DRAWN_BYTES).toString('hex')}`;
  const look = journalOf(state, taskKey({ instance: state.instance, caller: instance.caller, id })).look();
  if (!look.ok) return against(look);
  const earlier = earlierConversation(request, workspace.path, state, look, env);
  if (!earlier.ok) return against(earlier);
  const decision = decisionOn(request, situation, remembered.limits, earlier);
  if (!decision.ok) return against(decision);

  const origin = { instance: state.instance, caller: instance.caller, workspace: workspace.path };
  const form = seal(origin, { ...request, task: { ...request.task, id } }, decision, earlier.conversation);
  const { attempt } = form.task;
  const isKnown = look.view.forms.some(({ digest }) => digest === form.digest);
  // What was started before needs no check any more: the same request only gives the task as it stands.
  if (isKnown && look.view.runs.some((run) => run.attempt === attempt)) return { ...against(null, form), isStarted: true };
  if (look.view.cancelled.includes(attempt)) return against(refuse('cancelled', 'This attempt was cancelled.'), form);
  const problem = isKnown ? null : attemptProblem(look, form);
  if (problem) return against(problem, form);
  const ready = readyFor(form, { situation, state, verdict, env, moment: now() });
  if (!ready.ok) return against(ready, form);
  const isSilent = Object.keys(channels).length === 0;
  return against(isSilent ? refuse('notice_missing', 'No verified channel can show a notice on this host.', 'Start it from a host on which such a channel was observed to work.') : null, form);
};
