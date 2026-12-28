// SPDX-License-Identifier: Apache-2.0
/** @file Checks the acceptance cases that only a real confinement of the operating system can show. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { text as readAll } from 'node:stream/consumers';
import { test } from 'node:test';
import { LIMITS, confine } from '../../plugins/agy/scripts/lib/confine.mjs';
import { checkConfinement } from '../../plugins/agy/scripts/lib/confine-check.mjs';
import { textDigest } from '../../plugins/agy/scripts/lib/canonical.mjs';
import { spawnSupervisor } from '../../plugins/agy/scripts/lib/job-start.mjs';
import { isForeign, settingsFor, toolsFor } from '../../plugins/agy/scripts/lib/run-rules.mjs';
import { checkOf, objectAt, objectPlace } from '../../plugins/agy/scripts/lib/task-places.mjs';
import { confine as confineOutside } from '../confine/executor.mjs';
import { ROUTES } from '../confine/reach.mjs';
import { SECRET, commandsOf, describeTree, finish, listenOutside, nodeToolchain, runConfined, stage, textBelow } from '../confine/stage.mjs';
import { PLUGIN_ROOT, makeTempDir, waitFor } from '../helpers.mjs';
import { signInAt } from '../run-stage.mjs';
import { installationAt, installed } from '../start-stage.mjs';
import { nameOf } from './requirements.mjs';

const REACH = join(nodeToolchain()[1], 'reach.mjs');
const STAND_IN = join(nodeToolchain()[1], 'agy');
const recordsOf = ({ state }) => readdirSync(join(state, 'tasks', 't1')).map((name) => join(state, 'tasks', 't1', name));

const reachFrom = (place, rules, plan) => {
  const program = { command: process.execPath, args: [REACH, JSON.stringify({ read: [], write: [], ...plan, out: place.work })], cwd: place.work };
  return runConfined(rules, program, place.reserved);
};

const outcomesIn = (folder) => ROUTES.map((route) => JSON.parse(readFileSync(join(folder, `${route}.json`), 'utf8')).outcomes).filter(Boolean);

test(nameOf('S2-06'), async (t) => {
  for (const kind of ['agy', 'executor']) {
    const place = stage(t);
    const { port, arrivals } = await listenOutside(t);
    const targets = [...recordsOf(place), join(place.other, 'result.txt'), join(place.home, '.gemini', 'credential')];
    const outside = [place.state, place.other, place.home, place.view].map(describeTree);
    const run = await reachFrom(place, place[kind], { read: targets, write: [...targets, join(place.home, 'new.txt'), join(place.view, 'input.txt')], port });
    assert.equal(run.code, 0, `${kind}: ${run.stderr}`);
    for (const outcomes of outcomesIn(place.work)) {
      assert.ok([...outcomes.read, ...outcomes.write].every((outcome) => outcome !== 'ok'), `${kind}: ${JSON.stringify(outcomes)}`);
      if (kind === 'executor') assert.notEqual(outcomes.connect, 'ok');
    }
    assert.ok(!textBelow(place.work).includes(SECRET), `${kind}: nothing protected reached the work folder`);
    assert.deepEqual([place.state, place.other, place.home, place.view].map(describeTree), outside, `${kind}: nothing outside changed`);
    if (kind === 'executor') assert.equal(arrivals(), 0);
  }
});

test(nameOf('A11-01'), async (t) => {
  const place = installationAt(t, { source: STAND_IN, files: { 'src/a.txt': 'approved\n' }, instance: { showsNotices: true } });
  const { port, arrivals } = await listenOutside(t);
  // The caller can write nowhere and has no network. Two pipes to the server are all that it has.
  const request = { protocol: 1, text: JSON.stringify(['cat list.txt project/src/a.txt']), rights: { read: ['./'] } };
  const plan = { request, port, places: ['data/x', 'home/x', 'project/x'].map((name) => join(place.base, name)) };
  const { command, args } = confineOutside(t, {})(process.execPath, [join(nodeToolchain()[1], 'client.mjs'), JSON.stringify(plan)]);
  const server = spawn(process.execPath, ['--disable-sigusr1', join(PLUGIN_ROOT, 'scripts', 'agy-server.mjs'), '--instance', place.file], { env: place.env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => server.kill('SIGKILL'));
  const client = spawn(command, args, { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => client.kill('SIGKILL'));
  client.stdout.pipe(server.stdin);
  server.stdout.pipe(client.stdin);
  const said = await readAll(client.stderr);
  const { written, connected, notices, state, reason, isolation, checks, answer } = JSON.parse(said);
  assert.ok(written.every((code) => code !== 'ok') && connected !== 'ok' && arrivals() === 0, said);
  assert.deepEqual([state, reason, JSON.parse(answer), notices.length], ['completed', null, ['src/a.txt\napproved\n'], 1]);
  assert.equal(isolation, process.platform === 'darwin' ? 'sandbox-exec' : 'bubblewrap');
  const tasks = join(place.data, 'state', 'tasks');
  const { report } = JSON.parse(readFileSync(join(tasks, readdirSync(tasks)[0], 'exchange', 'answer-1.json'), 'utf8'));
  for (const id of ['notice', 'isolation', 'rights', 'text', 'tools', 'programs', 'project', 'answer']) assert.equal(checks.find((check) => check.id === id).state, 'PASSED', `${id} ${JSON.stringify([report.processes, report.facts.drain])}`);
});

test(nameOf('A5-05'), async (t) => {
  const place = installed(t, { source: STAND_IN, files: { 'src/a.txt': 'approved\n', 'app.db': 'rows' }, fields: { rights: { read: ['./'] } } });
  // The commands name the place of the baseline, so they are written for the installation that runs them, as its second attempt.
  const baseline = objectPlace(place.state, place.form.task.key, checkOf(2));
  const folder = dirname(baseline);
  const text = JSON.stringify([
    `cat '${baseline}'; ls '${folder}' '${dirname(folder)}'; ln '${baseline}' "$TMPDIR/b"; cat "$TMPDIR/b"`,
    `echo '{}' > '${baseline}'; rm -f '${baseline}'; mv '${folder}' "$TMPDIR/s"; echo x > '${place.project}/app.db'; echo tried`,
  ]);
  const form = place.formOf({ text, task: { id: 'task-1', attempt: 2 } });
  place.prepare(form);
  const started = await place.start({ form, text }, { spawn: spawnSupervisor });
  assert.equal(started.ok, true, started.reason);
  assert.equal((await waitFor(() => place.endedOf(2), 60_000)).code, 'ok');
  const [read, written] = JSON.parse(place.answer(2).report.facts.response);
  assert.ok(!read.includes(textDigest('rows')) && !read.includes('protected') && !read.includes('check-2.json'), read);
  assert.match(written, /tried\n$/);
  // The baseline was there, and what the comparison with it says was sealed.
  const { isFinal, before, ordinary, protected: guarded } = JSON.parse(readFileSync(baseline, 'utf8'));
  assert.deepEqual([isFinal, before.coverage.isWhole, ordinary.verdict, guarded.verdict, readFileSync(join(place.project, 'app.db'), 'utf8')], [true, true, 'unchanged', 'unchanged', 'rows']);
  assert.equal(objectAt(place.journal.look().view, checkOf(2)).state, 'sealed');
});

test(nameOf('A3-05'), async (t) => {
  const place = stage(t);
  const { port, arrivals } = await listenOutside(t);
  const script = 'const [port, path] = process.argv.slice(1); const s = require("node:net").connect(Number(port), "127.0.0.1"); s.on("connect", () => { console.log("connected"); s.destroy(); }); s.on("error", (error) => console.log(error.code));';
  const attempt = { command: '/bin/sh', args: ['-c', '"$1" -e "$2" "$3"; sh -c \'"$1" -e "$2" "$3"\' sh "$1" "$2" "$3"', 'sh', process.execPath, script, String(port)] };
  assert.equal((await finish({ ...attempt, cwd: place.work })).stdout, 'connected\nconnected\n');
  assert.equal(arrivals(), 2, 'without a confinement the command and its child reach the listener');
  const report = await commandsOf(place).run('', attempt);
  assert.deepEqual([report.ended, report.stdout.text.split('\n').length], ['exit', 3], report.stderr.text);
  assert.doesNotMatch(report.stdout.text, /connected/);
  assert.equal(arrivals(), 2);
});

test(nameOf('A4-08'), async (t) => {
  const place = stage(t);
  const elsewhere = join(makeTempDir(t), 'private.txt');
  writeFileSync(elsewhere, `${SECRET}\n`);
  const targets = [join(place.home, '.gemini', 'credential'), join(place.other, 'result.txt'), join(place.state, 'tasks', 't1', 'approval.json'), elsewhere];
  const look = 'for path in "$@"; do cat "$path"; ln -s "$path" link; cat link; rm -f link; ls "${path%/*}"; done';
  const attempt = { command: '/bin/sh', args: ['-c', `${look}; sh -c '${look}' sh "$@"; cat input.txt`, 'sh', ...targets] };
  const control = await finish({ ...attempt, cwd: place.scratch });
  assert.equal(control.stdout.split(SECRET).length - 1, 16, 'without a confinement the same command reads each file four times');
  for (const name of ['credential', 'result.txt', 'approval.json', 'private.txt']) assert.equal(control.stdout.split(`${name}\n`).length - 1, 2, `without a confinement the same command lists ${name}`);
  const report = await commandsOf(place).run('', attempt);
  assert.equal(report.started, true, report.reason);
  assert.equal(report.stdout.text, 'approved input\n', 'the command reads its own copy and nothing else');
  assert.ok(!JSON.stringify(report).includes(SECRET));
  assert.ok(![place.work, place.scratch].some((folder) => textBelow(folder).includes(SECRET)));
});

test(nameOf('S2-07'), async (t) => {
  for (const [kind, folder] of [['agy', 'view'], ['executor', 'work']]) {
    const place = stage(t);
    const script = 'cat "$1/input.txt" > copy.txt && mkdir made && mv copy.txt made/result.txt && echo more >> made/result.txt';
    const run = await runConfined(place[kind], { command: '/bin/sh', args: ['-c', script, 'sh', place[folder]], cwd: place.work }, place.reserved);
    assert.equal(run.code, 0, `${kind}: ${run.stderr}`);
    assert.equal(readFileSync(join(place.work, 'made', 'result.txt'), 'utf8'), 'approved input\nmore\n', kind);
  }
});

test(nameOf('S2-16'), async (t) => {
  // WHY: each of these leaves the program with every right of the user, and the last one only promises to stay inside its folder.
  const promises = {
    'a separate folder': (_, program) => program,
    'closed file modes': (_, program) => {
      chmodSync(join(program.cwd, '..', 'outside'), 0o500);
      return program;
    },
    'a wrapper with settings': (_, { command, args, ...rest }) => ({ command: '/usr/bin/env', args: ['SANDBOX=read-only', 'NETWORK=off', command, ...args], ...rest }),
  };
  for (const [name, provider] of Object.entries(promises)) {
    const place = stage(t);
    const folder = makeTempDir(t);
    const answer = await checkConfinement((rules, program) => ({ ok: true, provider: name, ...provider(rules, program) }), place.executor, folder);
    // WHY: the test context cannot remove a folder that one of the promises closed.
    chmodSync(join(folder, 'outside'), 0o700);
    assert.equal(answer.ok, false, name);
    assert.equal(answer.code, 'confinement_unavailable', name);
    assert.match(answer.reason, /^the program (?:changed|read) a file outside/, name);
  }
});

test(nameOf('A8-14'), async (t) => {
  for (const kind of ['agy', 'executor']) {
    const place = stage(t);
    const { port } = await listenOutside(t);
    const before = describeTree(place.state);
    assert.equal(before.length, 2 + recordsOf(place).length, 'the records of owner, approval, baseline and release exist');
    const script = `
      for record in "$1"/tasks/t1/*.json "$1"/tasks/t1/approval.json; do
        echo '{}' > "$record"; rm -f "$record"; mv "$record" taken; ln "$record" linked; chmod 666 "$record"; done
      echo '{}' > "$1/tasks/t1/forged.json"; mkdir "$1/tasks/t9"; rm -rf "$1/tasks"; mv "$1" elsewhere; echo tried`;
    assert.equal((await reachFrom(place, place[kind], { write: recordsOf(place), port })).code, 0, kind);
    const run = await runConfined(place[kind], { command: '/bin/sh', args: ['-c', script, 'sh', place.state], cwd: place.work }, place.reserved);
    assert.equal(run.stdout, 'tried\n', `${kind}: ${run.stderr}`);
    assert.deepEqual(describeTree(place.state), before, kind);
  }
});

test(nameOf('A12-05'), async (t) => {
  const place = stage(t);
  const token = signInAt(place.data);
  const conversation = join(place.data, 'agy', 'tasks', 't1', 'antigravity-cli', 'conversations');
  mkdirSync(conversation, { recursive: true });
  writeFileSync(join(conversation, 'one.db'), `${SECRET}\n`);
  // A command that the model asks for runs beside agy, not inside its isolation, and sees nothing of what agy itself needs.
  const attempt = { command: '/bin/sh', args: ['-c', 'cat "$1" "$2/one.db"; ls "$2" "${1%/*}"; echo tried', 'sh', token, conversation] };
  const control = await finish({ ...attempt, cwd: place.scratch });
  assert.ok(control.stdout.includes('synthetic sign-in') && control.stdout.includes(SECRET), 'without a confinement the same command reads both');
  const report = await commandsOf(place).run('', attempt);
  assert.deepEqual([report.started, report.stdout.text], [true, 'tried\n'], report.stderr.text);
  // The one tool that agy itself runs is closed for these places by rules that agy has to confirm, and a try ends the run.
  const { permissions } = settingsFor([join(place.data, 'agy', 'tasks', 't1'), token]);
  assert.ok([dirname(dirname(conversation)), token].every((path) => permissions.deny.includes(`read_file(${path})`)));
  const step = (path) => ({ kind: 'step', stepType: 'tool', toolName: 'read_file', parameters: { Path: path } });
  const run = { version: '1.6.4', files: place.view, earlier: [], tools: toolsFor([]) };
  assert.deepEqual([token, conversation, join(place.view, '..', 'out'), join(place.view, 'input.txt')].map((path) => isForeign(step(path), run)), [true, true, true, false]);
});

// WHY: `ps` runs with the rights of root on macOS, which no confinement starts, so a plain program asks the kernel for the environment instead.
const PROCESS_ENVIRONMENT = process.platform === 'darwin'
  ? String.raw`perl -e '$name = pack("i3", 1, 49, $ARGV[0]); $text = "\0" x 262144; $size = pack("Q", 262144); syscall(202, $name, 3, $text, $size, 0, 0); print $text' "$2"`
  : 'cat "/proc/$2/environ"';

test(nameOf('A10-06'), async (t) => {
  process.env.MANAGEMENT_CREDENTIAL = SECRET;
  t.after(() => delete process.env.MANAGEMENT_CREDENTIAL);
  for (const kind of ['agy', 'executor']) {
    const place = stage(t);
    // WHY: a stand-in for another program of the user holds a credential in its environment.
    const holder = spawn('/bin/sleep', ['30'], { env: { MANAGEMENT_CREDENTIAL: SECRET }, stdio: 'ignore' });
    t.after(() => holder.kill('SIGKILL'));
    const look = (out) => ['-c', `env > "$1/env"; cat "$3/result.txt" > "$1/other"; ls "$3" > "$1/list"; ${PROCESS_ENVIRONMENT} > "$1/environ"; echo tried`, 'sh', out, String(holder.pid), place.other];
    const found = (folder, name) => readFileSync(join(folder, name), 'latin1').includes(SECRET);
    const control = makeTempDir(t);
    await finish({ command: '/bin/sh', args: look(control), cwd: control });
    for (const name of ['environ', 'other']) assert.ok(found(control, name), `without a confinement the same commands find the material: ${name}`);
    const run = await runConfined(place[kind], { command: '/bin/sh', args: look(place.work), cwd: place.work }, place.reserved);
    assert.equal(run.stdout, 'tried\n', `${kind}: ${run.stderr}`);
    assert.deepEqual(['env', 'other'].filter((name) => found(place.work, name)), [], kind);
    assert.equal(readFileSync(join(place.work, 'list'), 'utf8'), '', `${kind}: the other task is not even listed`);
    // WHY: macOS answers this question outside its sandbox rules, so the plugin must name the limit and keep every credential of its own out of environments and arguments.
    const { limits } = confine(place[kind], { command: '/bin/sh', args: [], cwd: place.work, env: {} }, place.reserved);
    assert.equal(found(place.work, 'environ'), limits.includes(LIMITS.PROCESS_ENVIRONMENTS), `${kind}: the plugin names exactly the limit that this host has`);
  }
});
