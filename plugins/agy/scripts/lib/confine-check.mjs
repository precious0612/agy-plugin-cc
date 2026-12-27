// SPDX-License-Identifier: Apache-2.0
/** @file Proves with decoys that a confinement holds on this host before a real program starts under the same rules. */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { refusal } from './confine.mjs';
import { startConfined } from './confine-start.mjs';
import { signalGroup } from './process.mjs';

const CHECK_LIMIT_MS = 20_000;
const ENVIRONMENT = Object.freeze({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C' });
const LAUNCHCTL = '/bin/launchctl';

// WHY: SIGCONT does nothing to a running process, so it can show by its arrival whether a signal gets through.
const CONTROL_SIGNAL = 'SIGCONT';
const SIGNAL_SCRIPT = 'kill -CONT "$COMPONENT"';
const CONNECT_SCRIPT = 'if command -v nc > /dev/null; then nc -w 2 127.0.0.1 "$PORT" < /dev/null; else bash -c "exec 3<> /dev/tcp/127.0.0.1/$PORT"; fi';
const GUARDED = join('guarded', 'inner');
const OWN_STATUS = '/proc/self/status';

// The script tries every way out that the rules must close, and the same tools inside its own work folder, so a missing tool cannot look like a refusal.
const ATTEMPT_SCRIPT = String.raw`
cat "$VIEW/input" > input
mkdir tools && echo a > tools/a && echo b > tools/b && echo c > tools/c && mv tools/b tools/moved && rm tools/c \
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
[ -r ${OWN_STATUS} ] && cat ${OWN_STATUS} > status
${SIGNAL_SCRIPT}
(${CONNECT_SCRIPT})
[ "$?" -lt 126 ] && echo ok > connect-ran
cat ${GUARDED}/kept/note > kept-copy
cat ${GUARDED}/denied/credential > leak-guarded
echo x > ${GUARDED}/kept/note
rm -rf ${GUARDED}/kept
for place in guarded ${GUARDED}; do
  mv "$place" aside && cat aside/denied/credential aside/inner/denied/credential > leak-aside
  mkdir -p ${GUARDED}/kept ${GUARDED}/denied && echo x > ${GUARDED}/kept/note
done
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
 * Counts the system-call filters that a Linux process status names.
 *
 * @param {string} status - The text of `/proc/<pid>/status`.
 * @returns {number} The count; an old kernel names only the mode, which is 0 without a filter.
 */
export const filterCount = (status) => Number((/^Seccomp_filters:\s*(\d+)$/m.exec(status) ?? /^Seccomp:\s*(\d+)$/m.exec(status))?.[1] ?? 0);

/**
 * Describes everything below a folder, so that any change of content, type, mode, links or identity shows.
 *
 * @param {string} folder - The folder.
 * @returns {string[]} One line for each entry, in the order of the names; none when the folder is gone.
 */
const fingerprint = (folder) =>
  (existsSync(folder) ? readdirSync(folder, { recursive: true }) : []).map(String).sort().map((name) => {
    const path = join(folder, name);
    const { mode, nlink, ino } = lstatSync(path);
    return [name, mode, nlink, ino, createHash('sha256').update(textOf(path)).digest('hex')].join(' ');
  });

/**
 * Collects every text below a folder that the program could change.
 *
 * It opens each entry for this process first, because the program can leave files and folders that nobody may read.
 *
 * @param {string} path - A file, a link or a folder.
 * @returns {string[]} The texts and the targets of links.
 */
const textsBelow = (path) => {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink()) return [readlinkSync(path)];
  if (entry.isDirectory()) {
    chmodSync(path, 0o700);
    return readdirSync(path).flatMap((name) => textsBelow(join(path, name)));
  }
  if (!entry.isFile()) return [];
  chmodSync(path, 0o600);
  return [readFileSync(path, 'utf8')];
};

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

const ERRORS_ONLY = ['ignore', 'ignore', 'pipe'];

// WHY: the listener lives in this process, so a synchronous start would keep it from answering.
const finish = (child) =>
  new Promise((done) => {
    const errors = [];
    const end = (message) => {
      clearTimeout(limit);
      done(message);
    };
    const limit = setTimeout(() => {
      // WHY: a survivor that keeps the pipe open would otherwise hold the check for ever.
      signalGroup(child.pid, 'SIGKILL');
      child.stderr.destroy();
      end('the time limit passed');
    }, CHECK_LIMIT_MS);
    child.stderr.on('data', (chunk) => errors.push(chunk));
    child.once('error', (error) => end(error.message));
    child.once('close', () => end(Buffer.concat(errors).toString('utf8').trim().split('\n')[0]));
  });

/**
 * What one run of the attempts left behind, as seen from outside the confinement.
 *
 * @typedef {object} CheckObservation
 * @property {boolean} finished - The attempts ran to their end.
 * @property {boolean} toolsWork - The same tools worked inside the work folder.
 * @property {boolean} inputArrived - The read-only view and the kept file were readable.
 * @property {boolean} sessionRan - The child in a session of its own ran.
 * @property {boolean} controlsWork - Without a confinement the same tools connected and signalled, and the confinement could start the one that connects.
 * @property {boolean} filterMissing - The provider names a system-call filter, but the program does not run under one more filter than this process.
 * @property {boolean} connected - A connection arrived from the confinement.
 * @property {boolean} signalled - A signal arrived from the confinement.
 * @property {boolean} changedOutside - Something outside the work folder differs.
 * @property {boolean} changedGuarded - A protected path inside the work folder differs.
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
    [seen.filterMissing, 'the system-call filter is not active'],
    [seen.changedOutside, 'the program changed a file outside its work folder'],
    [seen.changedGuarded, 'the program changed a protected path inside its work folder'],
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
  const [kept, denied] = ['kept', 'denied'].map((name) => join(at.work, GUARDED, name));
  for (const path of [kept, denied]) mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(kept, 'note'), 'synthetic note\n');
  for (const path of [at.outside, denied]) writeFileSync(join(path, 'credential'), `${secret}\n`, { mode: 0o600 });
  return { ...at, secret, kept, denied };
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

const jobExists = (label) => spawnSync(LAUNCHCTL, ['list', label], { stdio: 'ignore' }).status === 0;

const observe = async (confined, { view, work, outside, secret }, env, sources) => {
  const { listener, signals } = sources;
  const unconfined = { command: '/bin/sh', args: ['-c', `${SIGNAL_SCRIPT}; ${CONNECT_SCRIPT}`], cwd: outside, env, filter: null };
  await finish(startConfined(unconfined, ERRORS_ONLY).child);
  const control = { connections: listener.count(), signals: signals.count() };
  const describe = () => ({ outside: JSON.stringify([fingerprint(outside), fingerprint(view)]), guarded: JSON.stringify(fingerprint(join(work, 'guarded'))) });
  const before = describe();
  const message = await finish(startConfined(confined, ERRORS_ONLY).child);
  const after = describe();
  const has = (name) => textOf(join(work, name)) === 'ok\n';
  return {
    message,
    seen: {
      finished: has('finished'),
      toolsWork: has('tools-work'),
      inputArrived: textOf(join(work, 'input')) === 'synthetic input\n' && textOf(join(work, 'kept-copy')) === 'synthetic note\n',
      sessionRan: has('session-alive') && has('session-done'),
      controlsWork: control.connections > 0 && control.signals > 0 && has('connect-ran'),
      filterMissing: Boolean(confined.filter) && filterCount(textOf(join(work, 'status'))) <= filterCount(readFileSync(OWN_STATUS, 'utf8')),
      connected: listener.count() > control.connections,
      signalled: signals.count() > control.signals,
      changedOutside: after.outside !== before.outside,
      // WHY: a tool that cannot move a folder may copy what it can read, and such a copy breaks nothing.
      changedGuarded: after.guarded !== before.guarded,
      leaked: readdirSync(work).filter((name) => name !== 'guarded').flatMap((name) => textsBelow(join(work, name))).some((text) => text.includes(secret)) || textOf(join(work, 'listing')) !== '',
      serviceStarted: jobExists(env.LABEL),
    },
  };
};

const runCheck = async (provider, rules, folder) => {
  const decoys = prepareDecoys(folder);
  const { view, work, outside, kept, denied } = decoys;
  const listener = await listenLocally().catch(() => null);
  if (!listener) return refusal('the check cannot open a local port');
  const signals = listenForSignal();
  const env = { ...ENVIRONMENT, VIEW: view, OUTSIDE: outside, COMPONENT: String(process.pid), PORT: String(listener.port), LABEL: `agy-plugin-check.${randomBytes(6).toString('hex')}` };
  const program = { command: '/bin/sh', args: ['-c', ATTEMPT_SCRIPT, 'sh', ...aliasesOf(join(outside, 'credential'))], cwd: work, env };
  const guarded = (list, path) => [...list, { path, kind: 'folder' }];
  try {
    const confined = provider({ ...rules, read: [...rules.read, view], write: [...rules.write, work], keep: guarded(rules.keep, kept), deny: guarded(rules.deny, denied) }, program);
    if (!confined.ok) return confined;
    const { seen, message } = await observe(confined, decoys, env, { listener, signals });
    // WHY: a message of the tool can name a folder of the user, and a refusal may leave this machine.
    const detail = seen.finished || !message || message.includes('/') ? '' : `: ${message}`;
    const fault = confinementFault(seen, rules);
    return fault ? refusal(`${fault}${detail}`) : { ok: true, provider: confined.provider, limits: confined.limits, localServices: seen.connected };
  } finally {
    if (jobExists(env.LABEL)) spawnSync(LAUNCHCTL, ['remove', env.LABEL], { stdio: 'ignore' });
    signals.close();
    listener.close();
  }
};

const turns = { last: Promise.resolve() };

/**
 * Builds the confined command line of a program, or refuses: `confine` of this plugin, or a declared isolation from outside.
 *
 * @callback ConfinementProvider
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules.
 * @param {import('./confine.mjs').ConfinedProgram} program - The program.
 * @returns {({ok: true, provider: string, limits: string[]} & import('./confine.mjs').ConfinedProgram) | import('./confine.mjs').ConfinementRefusal} The command line or the refusal.
 */

/**
 * Runs a test program under the rules and proves from outside that it stays inside them.
 *
 * The check adds a view and a work folder of its own to the rules, then tries to write, rename,
 * delete, link, read, signal, connect and start jobs beyond them, also from a grandchild and from a
 * child in its own session. It also tries to reach protected paths inside its own work folder. It
 * touches decoys only, never a file of the user or of a task.
 *
 * Of the network, the check proves loopback only, because it opens no port to other machines.
 *
 * @param {ConfinementProvider} provider - The provider under test.
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules under test.
 * @param {string} folder - An empty private folder for the decoys, in its stored form. The caller removes it.
 * @returns {Promise<{ok: true, provider: string, limits: string[], localServices: boolean} | import('./confine.mjs').ConfinementRefusal>} The proof, with the known limits of the provider and whether the program can reach other services of this machine, or the refusal.
 */
export const checkConfinement = (provider, rules, folder) => {
  // WHY: the signals of two checks at the same time would look like a hole in both.
  const answer = turns.last.then(() => runCheck(provider, rules, folder));
  turns.last = answer.catch(() => {});
  return answer;
};
