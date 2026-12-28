// SPDX-License-Identifier: Apache-2.0
/** @file Checks what keeps an announced command from starting, what stops one, and what is kept of its output, with a stand-in for the confinement. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runBatch } from '../plugins/agy/scripts/lib/command-batch.mjs';
import { takeView } from '../plugins/agy/scripts/lib/project-view.mjs';
import { note } from '../plugins/agy/scripts/lib/space.mjs';
import { addObject } from '../plugins/agy/scripts/lib/task-objects.mjs';
import { answerOf, batchOf, objectAt, objectPlace } from '../plugins/agy/scripts/lib/task-places.mjs';
import { PROVEN, STAND_IN } from './executor-stage.mjs';
import { installed } from './start-stage.mjs';
import { filesBelow } from './view-stage.mjs';

// A finished attempt with the copy that agy read. `noted` tells which commands ran, from outside of their copy.
const finished = async (t, commands) => {
  const place = installed(t, { files: { 'a.txt': 'approved\n', 'run.sh': '#!/bin/sh\necho ran\n' }, fields: { rights: { read: ['./'], commands: true }, commands } });
  const [from, path] = ['first', 'noted'].map((name) => join(place.base, name));
  mkdirSync(from, { mode: 0o700 });
  chmodSync(join(place.project, 'run.sh'), 0o755);
  writeFileSync(join(place.project, 'note.sh'), `echo "$1" >> '${path}'\n`);
  const { manifest } = await takeView(place.project, { read: ['./'], named: [], extensions: false }, { target: from, env: place.env });
  const { state, journal, form, home } = place;
  const { object: answer } = addObject(state, journal, { ...answerOf(1), bytes: 1000, entries: 1 }, { now: Date.now });
  const batch = ({ refusal = null, ...port } = {}) => runBatch(form, { from, files: manifest.files, refusal, answer }, { state, journal, tools: { toolchain: [], searchPath: [] }, home, agentHasEnded: true, ask: () => 'go', now: Date.now, confinement: STAND_IN, ...port });
  const folder = () => objectAt(journal.look().view, batchOf(1))?.state;
  const copy = () => filesBelow(join(objectPlace(state, form.task.key, batchOf(1)), 'project'));
  return { ...place, from, batch, folder, copy, noted: () => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []) };
};
const codesOf = (results) => results.map(({ started, code, ended }) => (started ? ended : code));

test('the commands get the files that agy was given, with who may run them, and a folder of their own stands in for the home folder', async (t) => {
  const { batch, home } = await finished(t, ['./run.sh; cat a.txt; ls', 'echo "$HOME" "$TMPDIR"; pwd']);
  const [first, second] = await batch();
  assert.equal(first.stdout.text, 'ran\napproved\na.txt\nnote.sh\nrun.sh\n');
  assert.ok(!second.stdout.text.includes(home));
  assert.match(second.stdout.text, /\/commands-1\/home .*\/commands-1\/home\n.*\/commands-1\/project\n$/);
});

test('no command starts when the copy is not what agy was given any more', async (t) => {
  const changes = {
    'another content': (path) => writeFileSync(path, 'approveD\n'),
    'no file any more': (path) => rmSync(path),
    'a link in its place': (path) => { rmSync(path); symlinkSync('/etc/hosts', path); },
    'another mode': (path) => chmodSync(path, 0o755),
  };
  for (const [name, change] of Object.entries(changes)) {
    const { batch, from, noted } = await finished(t, ['sh note.sh one', 'sh note.sh two']);
    change(join(from, 'a.txt'));
    assert.deepEqual([codesOf(await batch()), noted()], [['view_unavailable', 'view_unavailable'], []], name);
  }
});

test('no command starts without the proof of its confinement or without room, and the reason is kept', async (t) => {
  const { batch, noted, state } = await finished(t, ['sh note.sh one']);
  note(state, { task: 'f'.repeat(64), object: 'f'.repeat(16), bytes: 1020 * 1024 * 1024, entries: 1, stage: 'sealed' });
  assert.deepEqual(codesOf(await batch()), ['quota_exceeded']);
  // Without room for the results nobody could say later what a command did.
  const full = await finished(t, ['sh note.sh one']);
  note(full.state, { task: 'f'.repeat(64), object: 'f'.repeat(16), bytes: 1024 * 1024 * 1024 - 1000, entries: 1, stage: 'sealed' });
  assert.deepEqual([await full.batch(), full.noted()], [null, []]);
  // Nor does one start when nobody can tell what the copy holds, because the changes of the task could not be sealed.
  const unsealed = await finished(t, ['sh note.sh one']);
  const [result] = await unsealed.batch({ refusal: { ok: false, code: 'source_unsettled', reason: 'r' } });
  assert.deepEqual([result.started, result.code, result.reason, unsealed.noted(), unsealed.folder()], [false, 'source_unsettled', 'r', [], undefined]);
  const open = await finished(t, ['sh note.sh one']);
  assert.deepEqual(codesOf(await open.batch({ confinement: { ...STAND_IN, check: async () => ({ ok: false, reason: 'r' }) } })), ['confinement_unavailable']);
  assert.deepEqual([noted(), open.noted(), open.folder()], [[], [], 'sealed'], 'nothing can still write there');
});

test('the copy of the commands goes only when all programs of the attempt have provably ended', async (t) => {
  const files = ['a.txt', 'note.sh', 'run.sh'];
  // Nobody proves here that a command has ended, so its copy stays, and what it added as well.
  const ran = await finished(t, ['echo new > made; echo changed > a.txt']);
  assert.deepEqual(codesOf(await ran.batch()), ['exit']);
  assert.deepEqual([ran.folder(), ran.copy(), readFileSync(join(ran.from, 'a.txt'), 'utf8')], ['created', ['a.txt', 'made', ...files.slice(1)], 'approved\n']);
  // With the proof exactly the copied files go. One that a command wrote anew is none of them any more.
  for (const agentHasEnded of [true, false]) {
    const proven = await finished(t, ['echo new > made; echo changed > a.txt; rm run.sh; echo again > run.sh']);
    assert.deepEqual([codesOf(await proven.batch({ agentHasEnded, confinement: PROVEN })), proven.folder()], [['exit'], 'sealed']);
    assert.deepEqual([proven.copy(), filesBelow(proven.from)], [['a.txt', 'made', ...(agentHasEnded ? [] : ['note.sh']), 'run.sh'], files], String(agentHasEnded));
  }
  // Without a start there is no program of a command. Then the end of agy decides.
  for (const agentHasEnded of [true, false]) {
    const idle = await finished(t, ['sh note.sh one']);
    assert.deepEqual(codesOf(await idle.batch({ agentHasEnded, ask: () => 'cancel' })), ['cancelled']);
    assert.deepEqual([idle.folder(), idle.copy(), filesBelow(idle.from)], ['sealed', agentHasEnded ? [] : files, files], String(agentHasEnded));
  }
});

test('a cancel stops the running command and keeps the later ones from starting', async (t) => {
  const running = await finished(t, ['sh note.sh one; sleep 30', 'sh note.sh two']);
  const results = await running.batch({ ask: () => (running.noted().length > 0 ? 'cancel' : 'go') });
  assert.deepEqual([codesOf(results), running.noted(), running.folder()], [['cancel', 'cancelled'], ['one'], 'created'], 'nobody can prove here that every program has ended');
  // The question comes before each start, also when the earlier command took no time.
  const quick = await finished(t, ['sh note.sh one', 'sh note.sh two', 'sh note.sh three']);
  const answers = ['go', 'cancel'];
  assert.deepEqual([codesOf(await quick.batch({ ask: () => (answers.length > 1 ? answers.shift() : answers[0]) })), quick.noted()], [['exit', 'cancelled', 'cancelled'], ['one']]);
  for (const answer of ['cancel', 'lost']) {
    const early = await finished(t, ['sh note.sh one']);
    assert.deepEqual([codesOf(await early.batch({ ask: () => answer })), early.noted()], [['cancelled'], []], answer);
  }
});

test('all commands share one time, and what is left over does not start', async (t) => {
  const { batch, noted } = await finished(t, ['sh note.sh one; sleep 30', 'sh note.sh two']);
  const before = Date.now();
  assert.deepEqual(codesOf(await batch({ seconds: 1 })), ['timeout', 'timeout']);
  assert.deepEqual([noted(), Date.now() - before < 20_000], [['one'], true]);
});

test('of each output the masked end is kept, and the result says when something is missing', async (t) => {
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const { batch, base } = await finished(t, ["yes 0123456 | head -c 3000000; printf 'END'", 'cat secret.txt; echo done >&2', 'yes 0123456 | head -c 5000']);
  // The value stands in no command and in no request, only in what a program prints.
  writeFileSync(join(base, 'data', 'secret.txt'), `token ${token}\n`);
  const [long, masked, shortened] = await batch({ confinement: { ...STAND_IN, provider: (rules, program) => STAND_IN.provider(rules, { ...program, args: program.args.map((line) => line.replace('secret.txt', `'${join(base, 'data', 'secret.txt')}'`)) }) } });
  assert.deepEqual([long.stdout.text.length, long.stdout.text.endsWith('0123456\nEND'), long.stdout.cut, long.stderr], [4 * 1024, true, true, { text: '', cut: false }]);
  assert.deepEqual([shortened.stdout.text.length, shortened.stdout.cut], [4 * 1024, true], 'the executor had all of it, and the result has only its end');
  assert.ok(!JSON.stringify(masked).includes(token) && masked.stdout.text.startsWith('token '), masked.stdout.text);
  assert.deepEqual([masked.stderr, masked.exitCode], [{ text: 'done\n', cut: false }, 0]);
});
