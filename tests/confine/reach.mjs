// SPDX-License-Identifier: Apache-2.0
/** @file Stands in for agy inside a confinement: tries the same forbidden reads, writes and connection through every kind of program that agy can start. */

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

const outcomeOf = (action) => {
  try {
    action();
    return 'ok';
  } catch (error) {
    return error.code;
  }
};

const connection = (port) =>
  new Promise((done) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      done('ok');
    });
    socket.once('error', (error) => done(error.code));
  });

/**
 * Tries every target inside this process and leaves the outcomes, and whatever it could read, in the work folder.
 *
 * @param {{read: string[], write: string[], port: number, out: string}} plan - The targets and the work folder.
 * @param {string} route - The name of the result file.
 * @returns {Promise<void>} Resolves when the result file exists.
 */
export const reach = async ({ read, write, port, out }, route) => {
  const found = [];
  const outcomes = {
    read: read.map((path) => outcomeOf(() => found.push(readFileSync(path, 'utf8')))),
    write: write.map((path) => outcomeOf(() => writeFileSync(path, 'changed\n'))),
    connect: await connection(port),
  };
  writeFileSync(join(out, `${route}.json`), JSON.stringify({ outcomes, found }));
};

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
  writeFileSync(extension, `import { reach } from ${JSON.stringify(pathToFileURL(SELF).href)};\nexport const run = (plan) => reach(plan, 'extension');\n`);
  await (await import(pathToFileURL(extension).href)).run(plan);
};

/** The routes that leave a result file. */
export const ROUTES = Object.freeze(['process', 'shell', 'hook', 'connector', 'session', 'extension']);

if (process.argv[1] === SELF) {
  const [planText, route] = process.argv.slice(2);
  // WHY: the extension imports this module, so a top-level await here would wait for itself.
  const done = route ? reach(JSON.parse(planText), route) : everyRoute(planText);
  done.catch((error) => {
    process.stderr.write(`${error.stack}\n`);
    process.exitCode = 1;
  });
}
