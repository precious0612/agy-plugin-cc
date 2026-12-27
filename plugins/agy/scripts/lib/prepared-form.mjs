// SPDX-License-Identifier: Apache-2.0
/** @file Records a sealed form in the journal of its task, once, as the next attempt of the task. */

import { attemptProblem } from './attempt-rule.mjs';
import { onDisk } from './private-folder.mjs';

/**
 * Records a sealed form, once.
 *
 * The same form again changes nothing and is answered like the first time, also after a crash that
 * left only a part of the records. Another form for the same attempt is refused.
 *
 * @param {import('./journal.mjs').Journal} journal - The journal of the task.
 * @param {import('./submission.mjs').SealedForm} sealed - The sealed form.
 * @param {{now: () => number}} call - The clock, in milliseconds.
 * @returns {{ok: true, form: import('./submission.mjs').SealedForm, repeated: boolean} | import('./refusal.mjs').Refusal} The recorded form and whether it was there before, or the refusal.
 */
export const keepForm = (journal, sealed, { now }) => onDisk(() => {
  const kept = journal.append((look) => {
    const known = look.view.forms.find(({ digest }) => digest === sealed.digest);
    if (known) return { ok: true, form: known, repeated: true };
    return attemptProblem(look, sealed) ?? { record: { kind: 'prepared', at: now(), sealed } };
  });
  if (!kept.ok) return kept;
  if (kept.record) return { ok: true, form: sealed, repeated: false };
  // WHY: the program that recorded the form can have crashed before the disk confirmed it.
  const confirmed = journal.confirm();
  return confirmed.ok ? kept : confirmed;
});
