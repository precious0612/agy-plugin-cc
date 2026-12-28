// SPDX-License-Identifier: Apache-2.0
/** @file Tells before a submission what a request would get here and what is missing, from the same plan that a start follows. It repeats no text of the task. */

import { partsAfter, placeOf } from './diagnosis.mjs';
import { confinementOf, noticeOf } from './discovery.mjs';
import { grantOf } from './notice-text.mjs';
import { spaceOf } from './space.mjs';

const NOT_WRITTEN = 'The folder passes every check. Nothing was written, so whether it takes a new file is not known.';

const refusedAs = ({ code, reason, remedy }) => ({ code, reason, remedy, place: placeOf(code) });

const backendOf = (refusal) => {
  const parts = partsAfter({ place: placeOf(refusal?.code), reached: 'nothing' });
  const isMissing = parts.some(({ state }) => state === 'FAILED');
  return { status: isMissing ? 'BLOCKED' : 'NOT_RUN', note: 'This check starts no program. It only looks whether agy and its sign-in are there.', parts };
};

const blocked = (refusal) => ({ report: { status: 'BLOCKED', ...refusedAs(refusal) }, space: null });

const stateOf = (found) => {
  if (!found.ok) return blocked(found);
  const { state } = found;
  const space = spaceOf(state, null);
  if (!space.ok) return blocked(space);
  return {
    report: { status: 'PASSED', write: 'NOT_RUN', note: NOT_WRITTEN, isPrepared: state.isPrepared, protectedSince: state.protectedSince === null ? null : new Date(state.protectedSince).toISOString() },
    space: { used: space.installation, finished: space.finished, freeOnDisk: space.free, hints: space.hints },
  };
};

const conversationOf = ({ resume }, form) => {
  if (resume === null) return 'A new one. No earlier conversation is part of it.';
  return form === null ? `The one of attempt ${resume} cannot go on.` : `The one of attempt ${resume} goes on, with no more rights than it had.`;
};

const gapsIn = (situation, state, { refusal, form }) => [
  state.status === 'BLOCKED' ? 'The state folder cannot be used.' : null,
  situation.confinement.ok ? null : 'No confinement is there, so nothing can start.',
  situation.channels.length > 0 ? null : 'No way to show a notice is known on this host.',
  form !== null && form.needsApproval.length > 0 ? `A person must approve: ${form.needsApproval.join(', ')}. Nothing starts before that.` : null,
  situation.workspaces.length === 0 ? 'No project folder is known, so only a task without files can be meant.' : null,
  refusal === null ? null : 'The request would be refused as it is.',
].filter((gap) => gap !== null);

/**
 * Reports what a request would get, without submitting it.
 *
 * @param {import('./discovery.mjs').ServerSituation} situation - The facts since the start.
 * @param {import('./task-plan.mjs').Plan} plan - What was worked out for the request.
 * @returns {({ok: true} & Record<string, unknown>) | import('./refusal.mjs').Refusal} The report, also for a request that would be refused; or the refusal of a request that does not have the form.
 */
export const checkSubmission = (situation, plan) => {
  const { refusal, request, found, form = null } = plan;
  if (request === undefined) return refusal;
  const { report: state, space } = stateOf(found);
  return {
    ok: true,
    wouldStart: refusal === null && !plan.isStarted,
    wasStarted: plan.isStarted,
    state,
    backend: backendOf(refusal),
    execution: { status: refusal === null ? 'NOT_RUN' : 'BLOCKED', confinement: confinementOf(situation.confinement) },
    refusal: refusal === null ? null : refusedAs(refusal),
    grant: form === null ? null : grantOf(form),
    conversation: conversationOf(request, form),
    notice: noticeOf(situation),
    budget: { space, limits: situation.sizes.space, cost: 'agy names no price and no quota before a run.' },
    assumptions: [...(situation.confinement.ok ? ['The confinement passes its self-check.'] : []), 'The sign-in of agy still holds.', 'No parent task sets a narrower limit.'],
    gaps: gapsIn(situation, state, plan),
  };
};
