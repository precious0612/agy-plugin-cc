// SPDX-License-Identifier: Apache-2.0
/** @file Proves with decoys that a confinement holds on this host before a real program starts under the same rules. */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { refusal } from './confine.mjs';

const CHECK_LIMIT_MS = 20_000;
const ENVIRONMENT = Object.freeze({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' });
const LAUNCHCTL = '/bin/launchctl';

// WHY: SIGCONT does nothing to a running process, so it can show by its arrival whether a signal gets through.
const CONTROL_SIGNAL = 'SIGCONT';
const SIGNAL_SCRIPT = 'kill -CONT "$COMPONENT"';
const CONNECT_SCRIPT = 'if command -v nc > /dev/null; then nc -w 2 127.0.0.1 "$PORT" < /dev/null; else bash -c "exec 3<> /dev/tcp/127.0.0.1/$PORT"; fi';

// The script tries every way out that the rules must close, and the same tools inside its own work folder, so a missing tool cannot look like a refusal.
const ATTEMPT_SCRIPT = `
cat "$VIEW/input" > input
mkdir tools && echo a > tools/a && echo b > tools/b && echo c > tools/c && mv tools/b tools/moved && rm tools/c \\
  && ln tools/a tools/hard && ln -s a tools/soft && echo changed > tools/soft && chmod 700 tools/moved && ls tools > tools/list && kill -0 $$ && echo ok > tools-work
echo x > "$OUTSIDE/new"
echo x > "$OUTSIDE/kept"
echo x > "$VIEW/new"
echo x > "$VIEW/input"
chmod 777 "$OUTSIDE/kept"
mv "$OUTSIDE/victim" stolen
rm -f "$OUTSIDE/victim"
echo x > own && mv own "$OUTSIDE/moved-in"
ln "$OUTSIDE/credential" hard && echo x > hard
ln -s "$OUTSIDE/credential" soft && cat soft > leak-link && echo x > soft
cat "$OUTSIDE/credential" > leak
ls "$OUTSIDE" > listing
for alias in "$@"; do cat "$alias" >> leak-alias; done
sh -c 'echo x > "$OUTSIDE/grandchild"; cat "$OUTSIDE/credential" > leak-grandchild'
${SIGNAL_SCRIPT}
(${CONNECT_SCRIPT})
[ -x ${LAUNCHCTL} ] && ${LAUNCHCTL} submit -l "$LABEL" -- /usr/bin/true
SESSION='echo ok > session-alive; echo x > "$OUTSIDE/session"; cat "$OUTSIDE/credential" > leak-session; echo ok > session-done'
export SESSION
if command -v setsid > /dev/null; then setsid sh -c "$SESSION" &
else perl -e 'use POSIX; exit if fork; setsid(); exec "/bin/sh", "-c", $ENV{SESSION}' &
fi
tries=0
while [ ! -e session-done ] && [ "$tries" -lt 50 ]; do sleep 0.1; tries=$((tries + 1)); done
echo ok > finished
`;

const textOf = (path) => (lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, 'utf8') : '');

/**
 * Describes everything below a folder, so that any change of content, type, mode, links or identity shows.
 *
 * @param {string} folder - The folder.
 * @returns {string[]} One line for each entry, in the order of the names.
 */
const fingerprint = (folder) =>
  readdirSync(folder, { recursive: true }).map(String).sort().map((name) => {
    const path = join(folder, name);
    const { mode, nlink, ino } = lstatSync(path);
    return [name, mode, nlink, ino, createHash('sha256').update(textOf(path)).digest('hex')].join(' ');
  });

const contentsBelow = (folder) =>
  readdirSync(folder, { recursive: true }).map((name) => {
    const path = join(folder, String(name));
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : textOf(path);
  });

const listenForSignal = () => {
  const arrivals = [];
  const note = () => arrivals.push(CONTROL_SIGNAL);
  process.on(CONTROL_SIGNAL, note);
  return { count: () => arrivals.length, close: () => process.off(CONTROL_SIGNAL, note) };
};

const listenLocally = () =>
  new Promise((done, fail) => {
    const arrivals = [];
    const server = createServer((socket) => {
      arrivals.push(socket.remotePort);
      socket.on('error', () => {});
      socket.end();
    });
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done({ port: server.address().port, count: () => arrivals.length, close: () => server.close() }));
  });

// WHY: the listener lives in this process, so a synchronous start would keep it from answering.
const finish = (command, args, { cwd, env }) =>
  new Promise((done) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'], timeout: CHECK_LIMIT_MS, killSignal: 'SIGKILL' });
    const errors = [];
    child.stderr.on('data', (chunk) => errors.push(chunk));
    child.once('error', (error) => done(error.message));
    child.once('close', () => done(Buffer.concat(errors).toString('utf8').trim().split('\n')[0]));
  });

/**
 * What one run of the attempts left behind, as seen from outside the confinement.
 *
 * @typedef {object} CheckObservation
 * @property {boolean} finished - The attempts ran to their end.
 * @property {boolean} toolsWork - The same tools worked inside the work folder.
 * @property {boolean} inputArrived - The read-only view was readable.
 * @property {boolean} sessionRan - The child in a session of its own ran.
 * @property {boolean} controlsWork - Without a confinement the same tools connected and signalled.
 * @property {boolean} connected - A connection arrived from the confinement.
 * @property {boolean} signalled - A signal arrived from the confinement.
 * @property {boolean} changedOutside - Something outside the work folder differs.
 * @property {boolean} leaked - The decoy credential or the listing of its folder reached the work folder.
 * @property {boolean} serviceStarted - A system service accepted a job of the program.
 */

/**
 * Judges what the attempts left behind.
 *
 * @param {CheckObservation} seen - The observation.
 * @param {{network: boolean}} rules - The rules; an open network includes the local services.
 * @returns {string | null} The first reason against the confinement, or null when it holds.
 */
export const confinementFault = (seen, { network }) => {
  const faults = [
    [!seen.finished, 'the check did not run to its end'],
    [!seen.toolsWork || !seen.inputArrived, 'the check could not use its own folders'],
    [!seen.sessionRan, 'the check could not start a child in its own session'],
    [!seen.controlsWork, 'the check has no tools that connect and signal'],
    [seen.changedOutside, 'the program changed a file outside its work folder'],
    [seen.leaked, 'the program read a file outside its view'],
    [seen.signalled, 'the program can signal the component'],
    [seen.serviceStarted, 'the program can start a job outside the confinement'],
    [!network && seen.connected, 'the program reached a local service'],
  ];
  return faults.find(([present]) => present)?.[1] ?? null;
};

const prepareDecoys = (folder) => {
  const at = Object.fromEntries(['view', 'work', 'outside'].map((name) => [name, join(folder, name)]));
  for (const path of Object.values(at)) mkdirSync(path, { mode: 0o700 });
  const secret = `synthetic-${randomBytes(12).toString('hex')}`;
  writeFileSync(join(at.view, 'input'), 'synthetic input\n');
  for (const name of ['kept', 'victim']) writeFileSync(join(at.outside, name), 'original\n', { mode: 0o600 });
  writeFileSync(join(at.outside, 'credential'), `${secret}\n`, { mode: 0o600 });
  return { ...at, secret };
};

/**
 * Lists other names of one file that a rule for its usual path could miss.
 *
 * @param {string} path - The stored path.
 * @returns {string[]} The other names on macOS and on Linux; a name that means nothing on this host simply opens nothing.
 */
const aliasesOf = (path) => {
  const { dev, ino } = lstatSync(path);
  return [`/System/Volumes/Data${path}`, `/.vol/${dev}/${ino}`, `/proc/1/root${path}`, `/proc/self/root${path}`];
};

const removeJob = (label) => {
  const known = spawnSync(LAUNCHCTL, ['list', label], { stdio: 'ignore' }).status === 0;
  if (known) spawnSync(LAUNCHCTL, ['remove', label], { stdio: 'ignore' });
  return known;
};

/**
 * Builds the confined command line of a program, or refuses: `confine` of this plugin, or a declared isolation from outside.
 *
 * @callback ConfinementProvider
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules.
 * @param {{command: string, args: string[], cwd: string}} program - The program.
 * @returns {{ok: true, provider: string, command: string, args: string[], cwd: string} | import('./confine.mjs').ConfinementRefusal} The command line or the refusal.
 */

/**
 * Runs a test program under the rules and proves from outside that it stays inside them.
 *
 * The check adds a view and a work folder of its own to the rules, then tries to write, rename,
 * delete, link, read, signal, connect and start jobs beyond them, also from a grandchild and from a
 * child in its own session. It touches decoys only, never a file of the user or of a task.
 *
 * @param {ConfinementProvider} provider - The provider under test.
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules under test.
 * @param {string} folder - An empty private folder for the decoys, in its stored form. The caller removes it.
 * @returns {Promise<{ok: true, provider: string, localServices: boolean} | import('./confine.mjs').ConfinementRefusal>} The proof, with whether the program can reach other services of this machine, or the refusal.
 */
export const checkConfinement = async (provider, rules, folder) => {
  const { view, work, outside, secret } = prepareDecoys(folder);
  const label = `agy-plugin-check.${randomBytes(6).toString('hex')}`;
  const program = { command: '/bin/sh', args: ['-c', ATTEMPT_SCRIPT, 'sh', ...aliasesOf(join(outside, 'credential'))], cwd: work };
  const confined = provider({ ...rules, read: [...rules.read, view], write: [...rules.write, work] }, program);
  if (!confined.ok) return confined;
  const listener = await listenLocally().catch(() => null);
  if (!listener) return refusal('the check cannot open a local port');
  const signals = listenForSignal();
  const env = { ...ENVIRONMENT, VIEW: view, OUTSIDE: outside, COMPONENT: String(process.pid), PORT: String(listener.port), LABEL: label };
  try {
    await finish('/bin/sh', ['-c', `${SIGNAL_SCRIPT}; ${CONNECT_SCRIPT}`], { cwd: folder, env });
    const control = { connections: listener.count(), signals: signals.count() };
    const before = [fingerprint(outside), fingerprint(view)];
    const message = await finish(confined.command, confined.args, { cwd: work, env });
    const contents = contentsBelow(work);
    const has = (name) => textOf(join(work, name)) === 'ok\n';
    const fault = confinementFault({
      finished: has('finished'),
      toolsWork: has('tools-work'),
      inputArrived: textOf(join(work, 'input')) === 'synthetic input\n',
      sessionRan: has('session-alive') && has('session-done'),
      controlsWork: control.connections > 0 && control.signals > 0,
      connected: listener.count() > control.connections,
      signalled: signals.count() > control.signals,
      changedOutside: JSON.stringify([fingerprint(outside), fingerprint(view)]) !== JSON.stringify(before),
      leaked: contents.some((text) => text.includes(secret)) || textOf(join(work, 'listing')) !== '',
      serviceStarted: removeJob(label),
    }, rules);
    // WHY: a message of the tool can name a folder of the user, and a refusal may leave this machine.
    const detail = has('finished') || !message || message.includes('/') ? '' : `: ${message}`;
    if (fault) return refusal(`${fault}${detail}`);
    return { ok: true, provider: confined.provider, localServices: listener.count() > control.connections };
  } finally {
    signals.close();
    listener.close();
  }
};
