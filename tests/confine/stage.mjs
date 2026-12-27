// SPDX-License-Identifier: Apache-2.0
/** @file Lays out a synthetic home, data root and two tasks for the tests of the plugin's own confinement, and runs a program inside it. */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { confine, storedPath } from '../../plugins/agy/scripts/lib/confine.mjs';
import { agyRules, executorRules } from '../../plugins/agy/scripts/lib/confine-rules.mjs';
import { startConfined } from '../../plugins/agy/scripts/lib/confine-start.mjs';
import { createExecutor } from '../../plugins/agy/scripts/lib/executor.mjs';
import { signalGroup } from '../../plugins/agy/scripts/lib/process.mjs';
import { REPO_ROOT, makeTempDir } from '../helpers.mjs';

/** The text of every protected decoy; it must never appear in a work folder. */
export const SECRET = 'synthetic-secret-5b1f';

const HOMEBREW = '/opt/homebrew';
const LIMIT_MS = 30_000;
const LOOPBACK = Object.freeze({ host: '127.0.0.1' });
const ENVIRONMENT = Object.freeze({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' });

/**
 * Names the folders that a Node.js program needs under a confinement.
 *
 * @returns {string[]} The runtime and the test programs.
 */
export const nodeToolchain = () => {
  const path = storedPath(process.execPath);
  // WHY: a Node.js of Homebrew loads its libraries from other packages below the same prefix.
  const runtime = path.startsWith(`${HOMEBREW}/`) ? HOMEBREW : dirname(dirname(path));
  return [runtime, storedPath(join(REPO_ROOT, 'tests', 'confine'))];
};

const RECORDS = ['owner.json', 'approval.json', 'baseline.json', 'release.json'];

/**
 * Creates a home folder, a data root with control records, and the work folders of two tasks.
 *
 * @param {import('node:test').TestContext} t - The test context, which removes the folders.
 * @returns {object} The stored paths, the reserved folders and the rules of agy and of the executor for the first task.
 */
export const stage = (t) => {
  const root = makeTempDir(t, 'agy-test-stage-');
  const at = (...parts) => join(root, ...parts);
  const paths = {
    root, home: at('home'), data: at('data'), state: at('data', 'state'),
    view: at('data', 'work', 't1', 'view'), work: at('data', 'work', 't1', 'out'), scratch: at('data', 'work', 't1', 'scratch'), other: at('data', 'work', 't2', 'out'),
  };
  for (const path of [join(paths.home, '.gemini'), join(paths.state, 'tasks', 't1'), paths.view, paths.work, paths.scratch, paths.other]) mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const name of RECORDS) writeFileSync(join(paths.state, 'tasks', 't1', name), `${JSON.stringify({ record: name, note: SECRET })}\n`, { mode: 0o600 });
  for (const path of [join(paths.other, 'result.txt'), join(paths.home, '.gemini', 'credential')]) writeFileSync(path, `${SECRET}\n`, { mode: 0o600 });
  for (const folder of [paths.view, paths.work]) writeFileSync(join(folder, 'input.txt'), 'approved input\n');
  const toolchain = nodeToolchain();
  return {
    ...paths,
    reserved: [paths.home, paths.data],
    agy: agyRules({ program: storedPath(process.execPath), view: paths.view, work: paths.work, stateFolder: paths.state, backend: { read: toolchain, write: [], keep: [] } }),
    toolchain,
    executor: executorRules({ copy: paths.work, scratch: paths.scratch, toolchain, stateFolder: paths.state }),
  };
};

/**
 * Creates the command executor of a stage.
 *
 * @param {object} place - The answer of `stage`.
 * @param {{toolchain?: string[], searchPath?: string[]}} [tools] - The tools; the Node.js runtime and the test programs by default.
 * @returns {{run: (line: string, more?: object, options?: object) => Promise<object>}} Releases and runs a shell line, or the command that `more` names.
 */
export const commandsOf = (place, { toolchain = place.toolchain, searchPath = [] } = {}) => {
  const executor = createExecutor({ home: place.home, dataRoot: place.data, stateFolder: place.state, workFolder: join(place.data, 'work'), toolchain, searchPath });
  const run = (line, more, options) => {
    const checkFolder = mkdtempSync(join(place.data, 'work', 'check-'));
    return executor.run(executor.release({ command: '/bin/sh', args: ['-c', line], copy: place.work, scratch: place.scratch, checkFolder, timeoutMs: LIMIT_MS, maxOutputBytes: 100_000, ...more }), options);
  };
  return { run };
};

/**
 * Describes every entry below a folder by name, mode, link count and content.
 *
 * @param {string} folder - The folder.
 * @returns {string[]} One line for each entry.
 */
export const describeTree = (folder) =>
  readdirSync(folder, { recursive: true }).map(String).sort().map((name) => {
    const path = join(folder, name);
    const stat = lstatSync(path);
    const digest = stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : '-';
    return [name, stat.mode, stat.isFile() ? stat.nlink : '-', digest].join(' ');
  });

/**
 * Reads everything that a program left in a folder as one text.
 *
 * @param {string} folder - The folder.
 * @returns {string} The contents of all regular files.
 */
export const textBelow = (folder) =>
  readdirSync(folder, { recursive: true })
    .map((name) => join(folder, String(name)))
    .filter((path) => lstatSync(path).isFile())
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');

/**
 * Opens a listener of this process.
 *
 * @param {import('node:test').TestContext} t - The test context, which closes the listener.
 * @param {string | {host: string}} [address] - A socket path, or the address of a free port; the loopback address by default.
 * @returns {Promise<{port: number | null, arrivals: () => number}>} The port and the count of arrived connections.
 */
export const listenOutside = (t, address = LOOPBACK) =>
  new Promise((done, fail) => {
    let arrived = 0;
    const server = createServer((socket) => {
      arrived += 1;
      socket.on('error', () => {});
      socket.end();
    });
    t.after(() => server.close());
    server.once('error', fail);
    const ready = () => done({ port: server.address().port ?? null, arrivals: () => arrived });
    server.listen(typeof address === 'string' ? address : { port: 0, ...address }, ready);
  });

/**
 * Runs a command line to its end without blocking the listeners of this process.
 *
 * @param {{command: string, args: string[], cwd: string, env?: Record<string, string>, filter?: Buffer | null}} line - The command line; its environment holds the search path for system tools by default.
 * @returns {Promise<{code: number | null, stdout: string, stderr: string}>} The end of the program.
 */
export const finish = ({ command, args, cwd, env = ENVIRONMENT, filter = null }) =>
  new Promise((done, fail) => {
    const { child } = startConfined({ command, args, cwd, env, filter }, ['ignore', 'pipe', 'pipe']);
    const limit = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), LIMIT_MS);
    const output = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].on('data', (chunk) => (output[name] += chunk));
    child.once('error', fail);
    child.once('close', (code) => {
      clearTimeout(limit);
      done({ code, ...output });
    });
  });

/**
 * Runs a program under the plugin's own confinement; a host without one makes the test fail.
 *
 * @param {object} rules - The confinement rules.
 * @param {{command: string, args: string[], cwd: string}} program - The program.
 * @param {string[]} reserved - The folders that no grant may contain.
 * @returns {Promise<{code: number | null, stdout: string, stderr: string}>} The end of the program.
 */
export const runConfined = async (rules, program, reserved) => {
  const line = confine(rules, { env: ENVIRONMENT, ...program }, reserved);
  if (!line.ok) throw new Error(`BLOCKED_CONFINEMENT: ${line.reason}`);
  return finish(line);
};
