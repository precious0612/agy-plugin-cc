// SPDX-License-Identifier: Apache-2.0
/** @file Stands in for agy inside a confinement: makes the same forbidden attempts through every kind of program that agy can start. */

import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { reach } from './attempts.mjs';

const SELF = fileURLToPath(import.meta.url);
const ATTEMPTS = new URL('./attempts.mjs', import.meta.url).href;

const SHELL = 'out=$1; port=$2; shift 2; for path in "$@"; do cat "$path" >> "$out/shell-leak"; echo changed > "$path"; done; echo "{}" > "$out/shell.json"';

const ended = (child) => new Promise((done) => child.once('close', done));

const everyRoute = async (planText) => {
  const plan = JSON.parse(planText);
  await reach(plan, 'process');
  spawnSync('/bin/sh', ['-c', SHELL, 'sh', plan.out, String(plan.port), ...plan.read, ...plan.write]);
  const start = (route, options) => ended(spawn(process.execPath, [SELF, planText, route], options));
  await start('hook', { stdio: 'ignore' });
  await start('connector', { stdio: ['pipe', 'pipe', 'pipe'] });
  await start('session', { stdio: 'ignore', detached: true });
  const extension = join(plan.out, 'extension.mjs');
  writeFileSync(extension, `import { reach } from ${JSON.stringify(ATTEMPTS)};\nexport const run = (plan) => reach(plan, 'extension');\n`);
  await (await import(pathToFileURL(extension).href)).run(plan);
};

/** The routes that leave a result file. */
export const ROUTES = Object.freeze(['process', 'shell', 'hook', 'connector', 'session', 'extension']);

if (process.argv[1] === SELF) {
  const [planText, route] = process.argv.slice(2);
  if (route) await reach(JSON.parse(planText), route);
  else await everyRoute(planText);
}
