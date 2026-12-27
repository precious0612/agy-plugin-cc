// SPDX-License-Identifier: Apache-2.0
/** @file Tells before a submission what a request would get here and what is missing. It starts nothing, writes nothing and repeats no text of the task. */

import { ABILITIES, BACKEND_RIGHTS, GUARANTEES } from './abilities.mjs';
import { authorize } from './authorize.mjs';
import { confinementOf, noticeOf } from './discovery.mjs';
import { rememberedLimits } from './remembered-limits.mjs';
import { parseRequest } from './request.mjs';
import { spaceOf } from './space.mjs';
import { lookAtState } from './state-root.mjs';

const NO_START = 'This version has no operation that starts a task.';
const NOT_WRITTEN = 'The folder passes every check. Nothing was written, so whether it takes a new file is not known.';

const refusedAs = ({ code, reason, remedy }) => ({ code, reason, remedy });

const blocked = (refusal) => ({ report: { status: 'BLOCKED', ...refusedAs(refusal) }, space: null });
const passed = (isPrepared, since, space) => ({ report: { status: 'PASSED', write: 'NOT_RUN', note: NOT_WRITTEN, isPrepared, protectedSince: since === null ? null : new Date(since).toISOString() }, space });

const stateOf = (found) => {
  if (!found.ok) return blocked(found);
  if (found.state === null) return passed(false, null, null);
  const space = spaceOf(found.state, null);
  return space.ok ? passed(true, found.state.protectedSince, { used: space.installation, finished: space.finished, freeOnDisk: space.free, hints: space.hints }) : blocked(space);
};

// The limits that are known before a start. What only the start can find out is named among the assumptions.
const decisionOn = (request, { binding, confinement }, state) => {
  if (!binding.ok) return binding;
  const { limits, policy } = binding.instance;
  const remembered = rememberedLimits(state, binding.instance);
  if (!remembered.ok) return remembered;
  return authorize(request, {
    limits: { installation: limits, caller: limits, remembered: remembered.limits, parent: null },
    hostMode: binding.instance.kind === 'host' ? 'default' : 'none',
    backend: { confined: confinement.ok, rights: BACKEND_RIGHTS, guarantees: GUARANTEES },
    predecessor: null,
    policy,
  });
};

const isGranted = (right) => (Array.isArray(right) ? right.length > 0 : right);

const recipientsOf = ({ context }, { read, domains }) => [
  { service: 'the model service of agy', receives: ['the task text', ...(context === null ? [] : ['the context']), ...(isGranted(read) ? ['the approved files that the agent reads'] : [])] },
  ...(isGranted(domains) ? [{ service: 'the named web addresses', receives: ['the addresses that the agent opens'] }] : []),
];

const grantOf = (request, { effective, omitted, needsApproval }) => ({
  rights: { effective, omitted, needsApproval },
  tools: ABILITIES.filter(({ name }) => Object.hasOwn(effective, name) && isGranted(effective[name])).flatMap(({ tools }) => tools),
  network: { model: 'agy reaches its model service.', addresses: effective.domains, enforcedBy: 'agy' },
  recipients: recipientsOf(request, effective),
});

const workspaceGap = ({ workspaces }) => {
  if (workspaces.length === 0) return 'No workspace is known, so only a task without files can be meant.';
  return workspaces.length > 1 ? `The installation serves ${workspaces.length} workspaces, and nothing says yet which one is meant.` : null;
};

const gapsIn = (situation, state, decision) => [
  NO_START,
  state.status === 'BLOCKED' ? 'The state folder cannot be used.' : null,
  situation.confinement.ok ? null : 'No confinement is there, so nothing can start.',
  decision.ok ? null : 'The request is refused as it is.',
  situation.channels.length > 0 ? null : 'No way to show a notice is known on this host.',
  decision.ok && decision.needsApproval.length > 0 ? 'An approval is needed, and this version has no operation that takes one.' : null,
  situation.binding.instance?.verdictKeys ? 'The installation demands a signed verdict before each start, and this version has no operation that takes one.' : null,
  workspaceGap(situation),
].filter((gap) => gap !== null);

/**
 * Checks a request without submitting it.
 *
 * @param {import('./discovery.mjs').ServerSituation} situation - The facts since the start.
 * @param {unknown} raw - The request, in the form of a submission.
 * @returns {({ok: true} & Record<string, unknown>) | import('./refusal.mjs').Refusal} The report, also for a request that would be refused; or the refusal of a request that does not have the form.
 */
export const checkSubmission = (situation, raw) => {
  const parsed = parseRequest(raw, {});
  if (!parsed.ok) return parsed;
  const { request } = parsed;
  const { binding, workspaces } = situation;
  const found = binding.ok ? lookAtState(binding.instance, { workspaces }) : binding;
  const { report: state, space } = stateOf(found);
  const decision = decisionOn(request, situation, found.ok ? found.state : null);
  return {
    ok: true,
    wouldStart: false,
    state,
    backend: { status: 'NOT_RUN', note: 'This check starts no program and looks at no file of agy.' },
    execution: { status: 'BLOCKED', reason: NO_START, confinement: confinementOf(situation.confinement) },
    refusal: decision.ok ? null : refusedAs(decision),
    grant: decision.ok ? grantOf(request, decision) : null,
    conversation: request.resume === null ? 'A new one. No earlier conversation is part of it.' : 'The named job was not looked up, so whether its conversation can go on is not known.',
    notice: noticeOf(situation),
    budget: { space, limits: situation.sizes.space, cost: 'agy names no price and no quota before a run.' },
    assumptions: [...(situation.confinement.ok ? ['The confinement passes its self-check.'] : []), 'The host allows changes at the moment of the start.', 'No parent task sets a narrower limit.'],
    gaps: gapsIn(situation, state, decision),
  };
};
