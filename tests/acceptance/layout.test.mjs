// SPDX-License-Identifier: Apache-2.0
/** @file Checks where the files of a task lie, that nothing lies there which nobody registered, and that nothing but a release takes any of it away again. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { openJournal, taskKeysIn } from '../../plugins/agy/scripts/lib/journal.mjs';
import { fingerprintOf } from '../../plugins/agy/scripts/lib/measure.mjs';
import { note } from '../../plugins/agy/scripts/lib/space.mjs';
import { openState } from '../../plugins/agy/scripts/lib/state-root.mjs';
import { areaFolder, objectPlace } from '../../plugins/agy/scripts/lib/task-places.mjs';
import { alive, waitFor } from '../helpers.mjs';
import { asked, callerAt, replying, served } from '../operations-stage.mjs';
import { answering, seenBy } from '../run-stage.mjs';
import { situationOf } from '../start-stage.mjs';
import { everythingIn, filesBelow, foldersBelow } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const FILES = Object.freeze({ 'src/a.txt': 'approved\n', 'run.sh': 'echo ran\n' });
const READ = Object.freeze({ rights: { read: ['./'] } });
const WITH_COMMANDS = Object.freeze({ files: FILES, instance: { limits: { read: ['./'], commands: true } }, standing: { commands: true } });
const LOGGING = "writeFileSync(after('--log-file'), 'I1 started\\n');";
// It confirms the text and then waits until somebody stops it, or until the program that started it is gone.
const WAITING = answering("first(); process.stdin.once('data', () => emit({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } })); const starter = process.ppid; setInterval(() => { if (process.ppid !== starter) process.exit(0); }, 50);");

const openedAt = (place) => openState(situationOf(place).binding.instance, { workspaces: place.workspaces, create: false }).state;

// Every task of an installation with its records and its objects.
const tasksAt = (place) => {
  const state = openedAt(place);
  return taskKeysIn(state).map((key) => {
    const { records, view } = openJournal(state, key).look();
    return { key, records, objects: view.objects.map((entry) => ({ ...entry, place: objectPlace(state, key, entry) })), folders: ['state', 'work'].map((area) => areaFolder(state, key, area)) };
  });
};

// What the installation itself keeps, apart from the material of its tasks. The folder `agy` holds the data of agy, which is none of the plugin.
const OF_INSTALLATION = /^(?:agy\/|state\/instance\.json$|state\/space\/|state\/limits\/|state\/tasks\/[0-9a-f]{64}\/journal\/\d{6}\.json$)/;

/** Names every file in the data folder that is neither known to the installation nor part of an object of a task. */
const strangersIn = (place) => {
  const objects = tasksAt(place).flatMap((task) => task.objects).filter(({ state }) => ['created', 'sealed'].includes(state)).map((entry) => relative(place.data, entry.place));
  return filesBelow(place.data).filter((path) => !OF_INSTALLATION.test(path) && !objects.some((own) => path === own || path.startsWith(`${own}/`)));
};

const ownFilesOf = (task) => task.folders.flatMap((folder) => (existsSync(folder) ? everythingIn(folder).map((line) => `${folder} ${line}`) : []));

const startedAndHeard = async (place, fields) => {
  const { task } = await place.submit(fields);
  await waitFor(() => tasksAt(place).some(({ records }) => records.some(({ kind }) => kind === 'received')));
  return task;
};

// Each way in which an attempt can end, and what its report says then.
const ENDINGS = Object.freeze({
  completed: [{ ...WITH_COMMANDS, script: replying("'done'", LOGGING) }, async (place) => place.through({ rights: { read: ['./'], commands: true }, commands: ['sh run.sh; echo more > made'], context: 'c' })],
  failed: [{ files: FILES, script: answering("first(); console.error('Error: dial tcp: no such host'); process.stdin.resume(); setTimeout(() => process.exit(1), 50);") }, async (place) => place.through(READ)],
  stopped: [{ files: FILES, script: answering("first(); process.stdin.resume(); emit({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' } }); setInterval(() => {}, 1000);") }, async (place) => place.through(READ)],
  refused: [{ files: FILES, extra: { FAKE_AGY_VERSION: 'none' } }, async (place) => place.through(READ)],
  cancelled: [{ files: FILES, script: WAITING }, async (place) => {
    const task = await startedAndHeard(place, READ);
    await place.call('cancel', { task });
    return place.call('wait', { task, seconds: 60 });
  }],
  // The program that watches the run is killed, as when the computer runs out of memory.
  unknown: [{ files: FILES, script: WAITING }, async (place) => {
    const task = await startedAndHeard(place, READ);
    const [{ records }] = tasksAt(place);
    const pids = ['begun', 'spawned'].map((kind) => records.find((record) => record.kind === kind).pid);
    process.kill(pids[0], 'SIGKILL');
    await waitFor(() => pids.every((pid) => !alive(pid)));
    return place.call('status', { task });
  }],
});

const ended = async (t, name) => {
  const [options, act] = ENDINGS[name];
  const place = served(t, options);
  const report = await act(place);
  assert.equal(report.state, name, `${report.code}: ${report.reason}`);
  return { place, report };
};

test(nameOf('A8-06'), async (t) => {
  const place = served(t, { files: FILES });
  await place.through(READ);
  const marker = 'left-by-an-old-version';
  const old = ['state/inbox/task.json', 'state/inbox/deep/args.json', 'state/workspaces/w1/jobs/job-1.json', 'state/jobs/job-2/result.json', 'inbox/task.json', 'scratchpad/prompt.md', 'work/old-run/copy.txt'];
  for (const path of old) {
    mkdirSync(dirname(join(place.data, path)), { recursive: true, mode: 0o755 });
    writeFileSync(join(place.data, path), `{"text":"${marker}","task":"mine"`, { mode: 0o644 });
  }
  // Whoever tries to read this one fails.
  if (process.getuid() !== 0) chmodSync(join(place.data, 'state/inbox/task.json'), 0);
  const folders = ['state/inbox', 'state/workspaces', 'state/jobs', 'inbox', 'scratchpad', 'work/old-run'].map((path) => join(place.data, path));
  const look = () => folders.map((folder) => readdirSync(folder, { recursive: true }).map((name) => { const { mode, mtimeMs, ctimeMs, size, ino } = statSync(join(folder, String(name))); return [name, mode, mtimeMs, ctimeMs, size, ino].join(' '); }));
  const before = look();
  const caller = callerAt(place);
  const answers = [await caller.through({ ...READ, task: { id: 'mine' } }), await caller.call('status', {}), await caller.call('describe', {}), await caller.call('check', { request: asked(READ) }), await caller.call('result', { task: { id: 'mine' } }), await caller.call('cancel', { task: { id: 'mine' } })];
  assert.equal(answers[0].state, 'completed');
  assert.deepEqual([look(), JSON.stringify(answers).includes(marker), seenBy(place).texts], [before, false, ['Say hello.', 'Say hello.']]);
});

test(nameOf('A8-07'), async (t) => {
  const { place } = await ended(t, 'completed');
  const [task] = tasksAt(place);
  assert.deepEqual(task.objects.map((entry) => [entry.class, entry.shape, relative(place.data, entry.place).replace(task.key, 'KEY')]).sort(), [
    ['copy', 'tree', 'work/KEY/commands-1'],
    ['exchange', 'file', 'state/tasks/KEY/exchange/answer-1.json'],
    ['exchange', 'file', 'state/tasks/KEY/exchange/commands-1.json'],
    ['log', 'file', 'state/tasks/KEY/logs/agy-1.txt'],
    ['run', 'tree', 'work/KEY/run-1'],
  ]);
  assert.deepEqual([readdirSync(join(place.data, 'state')).sort(), readdirSync(task.folders[0]).sort(), strangersIn(place)], [['instance.json', 'space', 'tasks'], ['exchange', 'journal', 'logs'], []]);
});

test('however an attempt ends, no file is left that nobody registered, and every object is where its record says', async (t) => {
  for (const name of Object.keys(ENDINGS)) {
    const { place, report } = await ended(t, name);
    assert.deepEqual(strangersIn(place), [], name);
    for (const { objects } of tasksAt(place)) for (const entry of objects) assert.equal(existsSync(entry.place), entry.state !== 'withdrawn', `${name} ${entry.path} ${entry.state}`);
    // The copy of the project goes only when it is proven that nothing can still work in it, and its list stays with the answer in any case.
    const [{ folders: [, work] }] = tasksAt(place);
    const copy = filesBelow(join(work, 'run-1', 'files', 'project'));
    const isProven = report.checks.find(({ id }) => id === 'programs').state === 'PASSED';
    // The one that was refused had been asked for its version, and nobody watches a question so closely.
    if (['refused', 'unknown'].includes(name)) assert.equal(isProven, false, name);
    assert.deepEqual(copy, isProven ? [] : ['run.sh', 'src/a.txt'], name);
    assert.equal(report.openPoints.some((point) => point.startsWith('The copy of the project is still there.')), !isProven, name);
    if (name !== 'unknown') assert.deepEqual((await place.call('result', { task: report.task })).delivered.project.files.first.map(({ path }) => path), ['run.sh', 'src/a.txt'], name);
  }
});

test('the report names the copy of the project only while it is there', async (t) => {
  const isNamed = ({ openPoints }) => openPoints.some((point) => point.startsWith('The copy of the project is still there.'));
  // No program of agy ever started, so the copy was removed. A task without files never had one.
  const refused = served(t, { files: FILES });
  refused.env.STAND_IN_REFUSAL = 'confinement_unavailable';
  const report = await refused.through(READ);
  assert.deepEqual([report.code, isNamed(report)], ['confinement_unavailable', false]);
  assert.equal(isNamed(await served(t).through({})), false);
});

test(nameOf('A8-08'), async (t) => {
  const before = process.umask(0);
  try {
    const place = served(t, { ...WITH_COMMANDS, script: replying("'done'", LOGGING) });
    chmodSync(join(place.project, 'run.sh'), 0o755);
    chmodSync(place.data, 0o755);
    const { state } = await place.through({ rights: { read: ['./'], commands: true }, commands: ['sh run.sh'] });
    assert.equal(state, 'completed');
    const modeOf = (path) => (statSync(join(place.data, path)).mode & 0o777).toString(8);
    // What agy writes itself lies below `out`, and the folders above are closed to others.
    const own = (paths) => paths.filter((path) => !/^(?:agy|work\/[0-9a-f]{64}\/run-1\/out)(?:\/|$)/.test(path));
    const files = own(filesBelow(place.data));
    assert.ok(files.length > 15, String(files.length));
    for (const path of files) assert.equal(modeOf(path), path.endsWith('project/run.sh') ? '700' : '600', path);
    for (const path of own(foldersBelow(place.data))) assert.equal(modeOf(path), '700', path);
    assert.equal(modeOf('.'), '755', 'a folder that was there keeps its mode');
  } finally {
    process.umask(before);
  }
});

test(nameOf('A8-11'), async (t) => {
  const place = served(t, { ...WITH_COMMANDS, script: replying("'done'", LOGGING) });
  await place.through({ task: { id: 'mine' } });
  for (const [attempt, resume] of [[2, 1], [3, 1]]) await place.through({ task: { id: 'mine', attempt }, resume, text: `More ${attempt}.` });
  await place.through({ rights: { read: ['./'], commands: true }, commands: ['cat src/a.txt'], task: { id: 'other' } });
  const tasks = tasksAt(place);
  assert.deepEqual(tasks.map(({ objects }) => objects.length).sort(), [5, 9]);
  for (const { records, entry } of tasks.flatMap(({ records, objects }) => objects.map((one) => ({ records, entry: one })))) {
    const own = records.filter(({ object }) => object === entry.object);
    assert.deepEqual(own.map(({ kind }) => kind), ['object_registered', 'object_created', ...(entry.state === 'sealed' ? ['object_sealed'] : [])], entry.path);
    // The file system says that the object came after its registration, within the precision of its clock.
    assert.ok(statSync(entry.place).birthtimeMs >= own[0].at - 2, entry.path);
    if (entry.shape === 'file') assert.equal(entry.state, 'sealed', entry.path);
    if (entry.state === 'sealed') assert.deepEqual([entry.sealed.digest, entry.sealed.bytes], [fingerprintOf(entry.place).digest, fingerprintOf(entry.place).bytes], entry.path);
  }
  const needed = tasks.map(({ objects }) => objects.flatMap((entry) => entry.needs.map((one) => [entry.path, objects.find(({ object }) => object === one).path]))).sort((one, other) => one.length - other.length);
  // An attempt that goes on with a conversation needs what every earlier one of it left, one after the other.
  assert.deepEqual(needed, [[['commands-1.json', 'answer-1.json']], [['answer-2.json', 'answer-1.json'], ['answer-3.json', 'answer-2.json']]]);
});

test(nameOf('A8-20'), async (t) => {
  // What an attempt left whose watching program was killed: a further one does not even begin.
  const killed = await ended(t, 'unknown');
  const left = tasksAt(killed.place).flatMap(ownFilesOf);
  assert.equal((await killed.place.submit({ ...READ, task: { id: killed.report.task.id, attempt: 2 }, text: 'Another way.' })).ok, false);
  assert.deepEqual(tasksAt(killed.place).flatMap(ownFilesOf), left);
  // What a failed attempt left, while two further tasks run at the same time as the next attempt.
  const place = served(t, { script: ENDINGS.failed[0].script });
  const id = 'one';
  assert.equal((await place.through({ task: { id } })).state, 'failed');
  const [{ objects: first }] = tasksAt(place);
  const digests = (objects) => objects.map(({ place: at }) => [at, fingerprintOf(at).digest]);
  const before = digests(first);
  const started = await Promise.all([{ id, attempt: 2 }, { id: 'two' }, { id: 'three' }].map((task) => place.submit({ task, text: `For ${task.id}.` })));
  for (const { ok, reason, task } of started) {
    assert.equal(ok, true, reason);
    await place.call('wait', { task, seconds: 60 });
  }
  const all = tasksAt(place).flatMap(({ objects }) => objects);
  assert.deepEqual([all.length, new Set(all.map(({ place: at }) => at)).size, strangersIn(place)], [12, 12, []], 'no two objects share a place');
  assert.deepEqual(digests(first), before);
  // Something that a crash left in the place of the next attempt is not overwritten either.
  const [{ folders: [own] }] = tasksAt(place).filter(({ objects }) => objects.length > 3);
  writeFileSync(join(own, 'exchange', 'answer-3.json'), 'left behind');
  const refused = await place.through({ task: { id, attempt: 3 }, text: 'Once more.' });
  assert.deepEqual([refused.state, refused.code, readFileSync(join(own, 'exchange', 'answer-3.json'), 'utf8')], ['refused', 'record_conflict', 'left behind']);
});

test(nameOf('A8-21'), async (t) => {
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  const [text, context, response] = ['Look at <src> & say\nwhat "a.txt" holds, in one sentence.', 'The goal is a short sentence about the file.\nNothing else.', 'It says that the file was approved.\nThat is all.'];
  const writing = `const said = ${JSON.stringify([text, context, response])};
    writeFileSync(after('--log-file'), ['I1 started for person@example.com with ${secret}', 'I1 prompt=' + JSON.stringify(said[0]), 'I1 go=' + JSON.stringify(said[0]).replaceAll('<', '\\\\u003c').replaceAll('>', '\\\\u003e').replaceAll('&', '\\\\u0026'), ...said, 'I1 answer: ' + said[2].slice(0, 45), ('I1 ' + 'f'.repeat(96) + '\\n').repeat(4000), 'I1 the end', ''].join('\\n'));`;
  const place = served(t, { script: replying(JSON.stringify(response), writing) });
  const report = await place.through({ text, context });
  assert.deepEqual([report.state, report.run.log], ['completed', 'A masked log of agy is kept with the task.']);
  const [{ objects }] = tasksAt(place);
  const log = readFileSync(objects.find((entry) => entry.class === 'log').place, 'utf8');
  assert.ok(log.startsWith('I1 started for [REDACTED:email_address] with [REDACTED:service_token]\n') && log.includes('I1 the end\n'), log.slice(0, 200));
  assert.ok(Buffer.byteLength(log) < 130 * 1024 && /\[\d+ bytes of the raw log are not kept\]/.test(log), String(log.length));
  for (const line of [text, context, response].flatMap((one) => one.split('\n')).filter((one) => one.length >= 13)) for (const spelled of [line, JSON.stringify(line).slice(1, -1)]) assert.ok(!log.includes(spelled), spelled);
  // The raw log is gone, and without a log the report claims none.
  assert.ok(!filesBelow(place.data).some((path) => path.endsWith('agy.log')));
  assert.equal((await served(t).through({})).run.log, null);
});

test(nameOf('A9-03'), async (t) => {
  const place = served(t, { files: FILES });
  const other = join(place.base, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'b.txt'), 'b\n');
  const { task } = await place.through({ ...READ, task: { id: 'first' } });
  const [first] = tasksAt(place);
  const before = ownFilesOf(first);
  // The same installation now serves another project, with tasks that end in several ways.
  place.declare({ workspaces: [other] });
  const elsewhere = callerAt(place);
  assert.equal((await elsewhere.through({ ...READ, task: { id: 'second' } })).state, 'completed');
  assert.equal((await elsewhere.submit({ ...READ, task: { id: 'first', attempt: 2 }, resume: 1, text: 'More.' })).ok, false);
  await elsewhere.call('cancel', { task: { id: 'second' } });
  await elsewhere.call('status', {});
  assert.deepEqual(ownFilesOf(first), before);
  place.declare();
  assert.equal((await callerAt(place).call('result', { task })).answer.isWhole, true);
});

test(nameOf('A9-08'), async (t) => {
  for (const name of Object.keys(ENDINGS)) {
    const { place, report } = await ended(t, name);
    // Everything looks as if it had not been touched for years.
    for (const { folders } of tasksAt(place)) for (const folder of folders) for (const path of filesBelow(folder)) utimesSync(join(folder, path), 1_000_000_000, 1_000_000_000);
    const own = () => Object.fromEntries(tasksAt(place).flatMap(({ folders }) => folders).filter((folder) => existsSync(folder)).flatMap((folder) => filesBelow(folder).map((path) => [join(folder, path), `${statSync(join(folder, path)).mtimeMs} ${readFileSync(join(folder, path), 'base64')}`])));
    const before = own();
    // A session ends and another one begins, which looks at everything and starts something of its own.
    const client = place.connected();
    client.close();
    await client.end;
    const caller = callerAt(place, WITH_COMMANDS.standing);
    for (const [operation, input] of [['describe', {}], ['status', {}], ['check', { request: asked() }], ['result', { task: report.task }], ['cancel', { task: report.task }]]) await caller.call(operation, input);
    const next = await caller.submit({ task: { id: 'next' } });
    await caller.call('cancel', { task: next.task });
    await caller.call('wait', { task: next.task, seconds: 60 });
    // No room is left, and no room is made.
    note(openedAt(place), { task: 'f'.repeat(64), object: 'f'.repeat(16), bytes: 2 ** 40, entries: 1, stage: 'sealed' });
    assert.equal((await caller.submit({ task: { id: 'last' } })).code, 'quota_exceeded', name);
    const now = own();
    assert.ok(Object.keys(before).length > 5 && Object.keys(before).every((path) => now[path] === before[path]), name);
  }
});
