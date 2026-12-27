// SPDX-License-Identifier: Apache-2.0
/** @file Runs as a program of its own beside others: adds objects or records to a task as fast as it can and prints every answer. */

import { once } from 'node:events';
import process from 'node:process';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { keepForm } from '../plugins/agy/scripts/lib/prepared-form.mjs';
import { addObject } from '../plugins/agy/scripts/lib/task-objects.mjs';

const { state, form, limits, count, name, act } = JSON.parse(process.argv[2]);
const now = () => Date.now();
const journal = openJournal(state, form.task.key, { limits });

const ACTS = {
  objects: (index) => addObject(state, journal, { area: 'work', path: `${name}-${index}`, class: 'exchange', shape: 'file', bytes: 100, entries: 1 }, { limits, now }),
  records: (index) => journal.append(() => ({ record: { kind: 'receipt', form: form.digest, action: `${name}_${index}`, at: now() } })),
  same: () => journal.append(({ view }) => (view.objects.length > 0 ? { ok: false, code: 'seen' } : { record: { kind: 'object_registered', at: now(), object: '0'.repeat(16), area: 'work', path: 'one', class: 'log', shape: 'file', bytes: 1, entries: 1 } })),
  form: () => keepForm(state, journal, form, { requestId: `request-${name}`, limits, now }),
};

// WHY: all programs begin at the same moment, or the first would be done before the last one runs. So each says that it is ready and waits for a sign.
process.stdout.write('ready\n');
await once(process.stdin, 'data');
const answers = Array.from({ length: count }, (_, index) => ACTS[act](index));
process.stdout.write(JSON.stringify(answers.map(({ ok, code = null, object = null, number = null, repeated = null }) => ({ ok, code, object, number, repeated }))));
