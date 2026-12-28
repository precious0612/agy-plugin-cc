// SPDX-License-Identifier: Apache-2.0
/** @file Lays out the folders of one command and an executor with a stand-in for the confinement. */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FILTER_DESCRIPTOR, REPORT_DESCRIPTOR } from '../plugins/agy/scripts/lib/confine-start.mjs';
import { createExecutor } from '../plugins/agy/scripts/lib/executor.mjs';
import { makeTempDir } from './helpers.mjs';

/** A confinement that confines nothing. WHY: these tests are about the executor itself; the real confinement is checked in the confinement tests. */
export const STAND_IN = Object.freeze({
  provider: (rules, program) => ({ ok: true, provider: 'stand-in', limits: ['none'], filter: null, ...program }),
  check: async () => ({ ok: true }),
});

/** The same, with the proof of an end that only a namespace of Linux gives: the first process of the command names itself before it becomes the command. */
export const PROVEN = Object.freeze({
  ...STAND_IN,
  provider: (rules, program) => ({
    ...STAND_IN.provider(rules, program),
    filter: Buffer.from('none'),
    command: '/bin/sh',
    args: ['-c', String.raw`echo "{\"child-pid\": $$}" >&${REPORT_DESCRIPTOR}; exec "$@" ${FILTER_DESCRIPTOR}<&- ${REPORT_DESCRIPTOR}>&-`, 'sh', program.command, ...program.args],
  }),
});

/**
 * Creates the folders of a command and an executor for them.
 *
 * @param {import('node:test').TestContext} t - The test context, which removes the folders.
 * @param {{provider: Function, check: Function}} [isolation] - The confinement; the stand-in by default.
 * @returns {object} The folders, the executor, `shell` for a shell command and `run`, which releases and runs one.
 */
export const prepare = (t, isolation = STAND_IN) => {
  const root = makeTempDir(t);
  const at = (...parts) => join(root, ...parts);
  const config = { home: at('home'), dataRoot: at('data'), stateFolder: at('data', 'state'), workFolder: at('data', 'work'), toolchain: [at('tools')], searchPath: [at('tools', 'bin')] };
  const [copy, scratch, checkFolder] = ['copy', 'scratch', 'check'].map((name) => at('data', 'work', 't1', name));
  for (const path of [config.home, config.stateFolder, at('tools', 'bin'), copy, scratch, checkFolder, at('source')]) mkdirSync(path, { recursive: true });
  const executor = createExecutor(config, isolation);
  const shell = (line, more = {}) => ({ command: '/bin/sh', args: ['-c', line], copy, scratch, checkFolder, timeoutMs: 20_000, maxOutputBytes: 10_000, ...more });
  return { at, config, copy, scratch, executor, shell, run: (line, more, options) => executor.run(executor.release(shell(line, more)), options) };
};
