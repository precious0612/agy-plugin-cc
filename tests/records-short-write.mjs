// SPDX-License-Identifier: Apache-2.0
/** @file Runs as a program of its own under a limit on the size of files, records a form that is larger, and prints the answer. */

import process from 'node:process';
import { openJournal } from '../plugins/agy/scripts/lib/journal.mjs';
import { keepForm } from '../plugins/agy/scripts/lib/prepared-form.mjs';

const { state, form } = JSON.parse(process.argv[2]);
// WHY: without a listener the system ends the program instead of refusing the write.
process.on('SIGXFSZ', () => {});
const { ok, code } = keepForm(state, openJournal(state, form.task.key), form, { requestId: null, now: Date.now });
process.stdout.write(JSON.stringify({ ok, code }));
