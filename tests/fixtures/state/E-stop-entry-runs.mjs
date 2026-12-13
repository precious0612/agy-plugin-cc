// SPDX-License-Identifier: Apache-2.0
/** @file Runs the real Stop entry against a fixture runtime, with the review gate on where a test needs it. */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, startNode } from '../../helpers.mjs';

/** The real Stop entry. */
export const STOP_HOOK = join(PLUGIN_ROOT, 'scripts', 'stop-review-gate-hook.mjs');

/**
 * Builds the environment of the Stop entry for a fixture runtime.
 *
 * @param {{env: Record<string, string>, data: string}} runtime - The fixture runtime.
 * @param {Record<string, string>} [extra] - Further variables.
 * @returns {Record<string, string>} The environment.
 */
export const hookEnv = (runtime, extra = {}) => ({ ...runtime.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: runtime.data, ...extra });

/**
 * Turns the review gate on for one workspace of a fixture runtime.
 *
 * @param {{stateRoot: string}} runtime - The fixture runtime.
 * @param {string} key - The workspace key.
 * @returns {void}
 */
export const enableGate = (runtime, key) => {
  mkdirSync(join(runtime.stateRoot, 'workspaces', key), { recursive: true, mode: 0o700 });
  writeFileSync(join(runtime.stateRoot, 'workspaces', key, 'gate.json'), JSON.stringify({ schemaVersion: 1, enabledAt: '2026-12-01T00:00:00.000Z', disclosureVersion: 'v1' }));
};

/**
 * Starts the Stop entry with an open stdin and waits for its exit.
 *
 * @param {import('node:child_process').SpawnOptions} options - The spawn options of the entry.
 * @param {number} boundMs - The wait after which the entry gets SIGKILL.
 * @returns {Promise<{code: number | null, stdout: string, ms: number}>} The exit code, the stdout text and the time from the start to the exit.
 */
export const runWithOpenStdin = (options, boundMs) =>
  new Promise((resolve) => {
    const started = Date.now();
    const child = startNode(STOP_HOOK, ['Stop'], options);
    const out = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), boundMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), ms: Date.now() - started });
    });
  });
