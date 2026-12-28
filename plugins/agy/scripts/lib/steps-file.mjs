// SPDX-License-Identifier: Apache-2.0
/** @file Keeps the last step of agy in a small file beside its working folder, where agy can neither read nor write it, and reads it for whoever waits. */

import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onDisk } from './private-folder.mjs';
import { isSteps, stepsAfter } from './progress.mjs';
import { projectFileOf } from './run-rules.mjs';
import { readChecked } from './state.mjs';

const NAME = 'steps.json';
const MOST_BYTES = 16 * 1024;

/**
 * Opens the file of one run.
 *
 * @param {string} folder - The folder of the run.
 * @param {{files: string, given: ReadonlySet<string>}} run - The working folder of agy in it, and the files of the project that agy was given.
 * @returns {import('./agent-run.mjs').RunPort['whenStep']} Takes each message about a step. A disk that refuses costs the display and never the run.
 */
export const stepKeeper = (folder, { files, given }) => {
  let steps = null;
  const [path, draft] = [NAME, `${NAME}.new`].map((name) => join(folder, name));
  return ({ index, tool, path: place }) => {
    const next = stepsAfter(steps, { index, tool, target: projectFileOf(place, files, given) });
    if (next === steps) return;
    steps = next;
    onDisk(() => {
      writeFileSync(draft, JSON.stringify(steps), { mode: 0o600 });
      renameSync(draft, path);
      return { ok: true };
    });
  };
};

/**
 * Reads how far agy has come in a run that goes on.
 *
 * @param {string} folder - The folder of the run.
 * @returns {import('./progress.mjs').Steps | null} The steps, or null when nothing readable says it.
 */
export const stepsIn = (folder) => {
  const read = readChecked(join(folder, NAME), { maxBytes: MOST_BYTES, validate: isSteps });
  return read.status === 'valid' ? read.value : null;
};
