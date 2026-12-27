// SPDX-License-Identifier: Apache-2.0
/** @file Records a sealed form in the journal of its task, and binds the request id of the caller to exactly this form. */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { digestOf } from './canonical.mjs';
import { onDisk, privateFolder } from './private-folder.mjs';
import { refuse } from './refusal.mjs';
import { LIMITS } from './space-rule.mjs';
import { createLinked, flushFolder, readChecked } from './state.mjs';
import { spellingConflict } from './task-identity.mjs';

const VERSION = 1;
const ENTRY_BYTES = 1024;

const isEntry = (value) => value?.version === VERSION && typeof value.form === 'string' && Object.keys(value).length === 2;

const entriesIn = (folder) => readdirSync(folder).filter((name) => !name.startsWith('.')).length;

/**
 * Binds a request id to a form. The entry belongs to all tasks of a caller, so the same id cannot serve another task either.
 *
 * @returns {import('./refusal.mjs').Refusal | null} The refusal, or null when the id stands for exactly this form.
 */
const claim = (state, sealed, requestId, limits) => {
  const folder = join(state.folder, 'requests');
  const path = join(folder, `${digestOf({ instance: sealed.instance, caller: sealed.caller, request: requestId })}.json`);
  const read = () => readChecked(path, { maxBytes: ENTRY_BYTES, validate: isEntry });
  const created = () => {
    privateFolder(folder);
    // WHY: an entry is never taken back, because another program could already rely on it. So programs at the same moment can pass this limit, each by one small file.
    if (entriesIn(folder) < limits.requests) createLinked(path, { version: VERSION, form: sealed.digest });
    return read();
  };
  const before = read();
  const { status, value, problem } = before.status === 'absent' ? created() : before;
  if (status === 'absent') return refuse('quota_exceeded', 'This installation remembers no further request id.');
  if (problem === 'open') return refuse('state_unavailable', 'The record of this request id cannot be opened now.');
  if (status === 'invalid') return refuse('state_integrity_unproven', 'The record of this request id cannot be read.', 'Use a new request id.');
  for (const above of [folder, state.folder]) flushFolder(above);
  return value.form === sealed.digest ? null : refuse('request_conflict', 'This request id was used for another request.');
};

/**
 * Records a sealed form, once.
 *
 * The same form again changes nothing and is answered like the first time, also after a crash that
 * left only a part of the records. A request id that was used for another form is refused.
 *
 * @param {import('./state-root.mjs').OpenState} state - The open state.
 * @param {import('./journal.mjs').Journal} journal - The journal of the task.
 * @param {import('./submission.mjs').SealedForm} sealed - The sealed form.
 * @param {object} call - The circumstances of the call.
 * @param {string | null} call.requestId - The checked id that the caller gave its request, or null.
 * @param {import('./space-rule.mjs').Limits} [call.limits] - The limits of the installation.
 * @param {() => number} call.now - The clock, in milliseconds.
 * @returns {{ok: true, form: import('./submission.mjs').SealedForm, repeated: boolean} | import('./refusal.mjs').Refusal} The recorded form and whether it was there before, or the refusal.
 */
export const keepForm = (state, journal, sealed, { requestId, limits = LIMITS, now }) => onDisk(() => {
  const decide = ({ view }) => {
    const known = view.forms.find(({ digest }) => digest === sealed.digest);
    if (known) return { ok: true, form: known, repeated: true };
    if (view.forms.some(({ task }) => spellingConflict(task.id, sealed.task.id))) return refuse('invalid_request', 'The task id differs from an earlier one only in the size of its letters.');
    return { record: { kind: 'prepared', at: now(), sealed } };
  };
  // WHY: a form that the journal would refuse must not use up the request id.
  const expected = journal.preview(decide);
  if (!expected.ok) return expected;
  const claimed = requestId === null ? null : claim(state, sealed, requestId, limits);
  if (claimed) return claimed;
  const kept = journal.append(decide);
  if (!kept.ok) return kept;
  if (kept.record) return { ok: true, form: sealed, repeated: false };
  // WHY: the program that recorded the form can have crashed before the disk confirmed it.
  const confirmed = journal.confirm();
  return confirmed.ok ? kept : confirmed;
});
