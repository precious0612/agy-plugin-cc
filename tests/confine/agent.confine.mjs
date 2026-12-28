// SPDX-License-Identifier: Apache-2.0
/** @file Runs a task through the real supervisor and the isolation of the product, with a stand-in that tries from inside what agy must reach and what it must not. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { confinementHere } from '../../plugins/agy/scripts/lib/confine.mjs';
import { spawnSupervisor } from '../../plugins/agy/scripts/lib/job-start.mjs';
import { openOperations } from '../../plugins/agy/scripts/lib/operations.mjs';
import { identity, isStillRunning } from '../../plugins/agy/scripts/lib/process.mjs';
import { PLUGIN_ROOT } from '../helpers.mjs';
import { asked, callerAt } from '../operations-stage.mjs';
import { installationAt, installed, situationOf } from '../start-stage.mjs';
import { everythingIn } from '../view-stage.mjs';

const AGY = fileURLToPath(new URL('agy', import.meta.url));

/**
 * Runs shell commands as agy itself, inside the isolation of the product.
 *
 * @param {import('node:test').TestContext} t - The test.
 * @param {(place: object) => Record<string, string>} commandsFor - Gives the commands by name, for an installation with one project.
 * @returns {Promise<{place: object, said: Record<string, string>, end: object, answer: object}>} The installation, what each command printed, the last record and the kept answer.
 */
const insideOf = async (t, commandsFor) => {
  const options = { source: AGY, files: { 'src/a.txt': 'approved\n', '.env': 'SECRET=synthetic\n' }, fields: { rights: { read: ['./'] } } };
  const draft = installed(t, options);
  // The commands name places of the installation, so they are written for the one that runs them.
  const commands = commandsFor(draft);
  const text = JSON.stringify(Object.values(commands));
  const form = draft.formOf({ text, task: { id: 'task-1', attempt: 2 } });
  draft.prepare(form);
  const started = await draft.start({ form, text }, { spawn: spawnSupervisor });
  assert.equal(started.ok, true, started.reason);
  const end = await waitForEnd(draft);
  const answer = existsSync(join(draft.folderOf('state'), 'exchange', 'answer-2.json')) ? draft.answer(2) : null;
  assert.deepEqual([end.outcome, end.code], ['completed', 'ok'], JSON.stringify(answer?.report.facts.stderrTail));
  const said = JSON.parse(answer.report.facts.response);
  return { place: draft, end, answer, said: Object.fromEntries(Object.keys(commands).map((name, index) => [name, said[index]])) };
};

const waitForEnd = async (place) => {
  for (let left = 600; left > 0; left -= 1) {
    const end = place.endedOf(2);
    if (end) return end;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`the run did not end: ${place.kinds().join(', ')}`);
};

const ownOf = (place) => join(place.data, 'agy', 'tasks', place.form.task.key);

test('Isolation of the product: a task runs to its answer, reads its copy, and agy writes only its own work', async (t) => {
  const { place, said, answer } = await insideOf(t, (at) => ({
    list: 'cat list.txt project/src/a.txt; ls -a project',
    work: `echo kept > '${ownOf(at)}/antigravity-cli/brain/note' && cat '${ownOf(at)}/antigravity-cli/brain/note'; echo t > "$TMPDIR/t" && cat "$TMPDIR/t"`,
    signIn: `cat '${ownOf(at)}/antigravity-cli/antigravity-oauth-token-unified'`,
    environment: 'env | sort',
  }));
  assert.deepEqual(said.list.split('\n').filter((line) => !['.', '..', ''].includes(line)), ['src/a.txt', 'approved', 'src']);
  assert.deepEqual([said.work, said.signIn], ['kept\nt\n', 'synthetic sign-in\n']);
  assert.match(said.environment, /^AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true$/m);
  assert.ok(said.environment.includes(`HOME=${place.home}\n`));
  assert.deepEqual([answer.given.isolation.provider, answer.report.writers], [process.platform === 'darwin' ? 'sandbox-exec' : 'bubblewrap', 'stopped']);
  assert.ok(!existsSync(join(place.folderOf('work'), 'run-2', 'check')), 'nothing of the self-check is left');
  // The supervisor also named its start, as this system tells it, so another program with its number is not taken for it.
  const { started, at } = place.records().find(({ kind }) => kind === 'begun');
  const { startedAt } = await identity(process.pid);
  assert.deepEqual([typeof started, await isStillRunning({ pid: process.pid, started: startedAt }), await isStillRunning({ pid: process.pid, started: 'another start' })], ['string', true, false]);
  // macOS tells whole seconds, in the time zone that was asked for.
  if (process.platform === 'darwin') assert.ok(at - Date.parse(`${started} UTC`) >= 0 && at - Date.parse(`${started} UTC`) < 60_000, `${started} ${at}`);
});

test('Isolation of the product: the example client, started like any program, gets the answer of a task from the real server', (t) => {
  const place = installationAt(t, { source: AGY, files: { 'src/a.txt': 'approved\n' }, instance: { showsNotices: true } });
  const server = join(PLUGIN_ROOT, 'scripts', 'agy-server.mjs');
  const ask = (text, ...flags) => spawnSync(process.execPath, [join(PLUGIN_ROOT, 'examples', 'client.mjs'), server, place.file, ...flags], { env: place.env, input: text, encoding: 'utf8', timeout: 90_000 });
  const read = ask(JSON.stringify(['cat list.txt project/src/a.txt', 'ls project']), '--read');
  assert.deepEqual([read.status, read.stdout], [0, JSON.stringify(['src/a.txt\napproved\n', 'src\n'])], read.stderr);
  assert.match(read.stderr, /^agy reads a copy of project: no changes, web or commands; no secrets or ignored files\.\nGoes to its model service\. Task task-[0-9a-f]{16}\.1, default model, 30 min\. Starts now\.\n$/);
  const plain = ask(JSON.stringify(['ls']));
  assert.deepEqual([plain.status, plain.stdout], [0, '[""]'], plain.stderr);
});

test('Isolation of the product: a conversation goes on in the next attempt, with a new copy and without a way to the old one', async (t) => {
  const place = installationAt(t, { source: AGY, files: { 'a.txt': 'first\n' }, instance: { showsNotices: true } });
  const operate = openOperations({ ...situationOf(place), confinement: confinementHere({ platform: process.platform, arch: process.arch }) }, { env: place.env });
  const around = { say: async () => true, signal: new AbortController().signal };
  const through = async (attempt, commands, more = {}) => {
    const started = await operate('start', { request: { protocol: 1, task: { id: 'mine', attempt }, text: JSON.stringify(commands), rights: { read: ['./'] }, ...more } }, around);
    assert.equal(started.ok, true, started.reason);
    const report = await operate('wait', { task: started.task, seconds: 90 }, around);
    assert.deepEqual([report.state, report.reason], ['completed', null]);
    return JSON.parse((await operate('result', { task: started.task }, around)).answer.part.text);
  };
  const [first] = await through(1, ['cat project/a.txt; pwd']);
  assert.equal(first, 'first\n.\n');
  writeFileSync(join(place.project, 'a.txt'), 'second\n');
  const [now, old] = await through(2, ['cat project/a.txt', 'cat ../../run-1/files/list.txt 2>/dev/null || echo closed'], { resume: 1 });
  assert.deepEqual([now, old], ['second\n', 'closed\n']);
});

test('Isolation of the product: an announced command changes its own copy and reaches neither the project, the copy of agy, the home folder nor the records', async (t) => {
  const secret = 'synthetic-secret-3c9e';
  const place = installationAt(t, { source: AGY, files: { 'a.txt': 'approved\n', 'src/b.txt': 'b\n' }, instance: { showsNotices: true, limits: { read: ['./'], commands: true } } });
  writeFileSync(join(place.home, 'token'), `${secret}\n`);
  writeFileSync(join(place.project, 'probe.sh'), [
    'echo changed > a.txt',
    `cat '${place.home}/token' '${place.token}' '${place.project}/a.txt' ../../run-1/files/project/a.txt`,
    `ls '${place.home}' '${place.data}/state' '${place.data}/agy' ../../run-1`,
    `echo x > '${place.project}/new'; echo x > ../../run-1/files/project/new; echo x > ../new; echo x > '${place.data}/state/new'`,
    // The plugin removes its copy later, from outside of the confinement. A link in the place of a folder must not lead it into the project.
    `mv src gone; ln -s '${place.project}/src' src`,
    'echo done',
  ].join('\n'));
  const before = everythingIn(place.project);
  const call = callerAt(place, { commands: true }).open({ spawn: spawnSupervisor, situation: { confinement: confinementHere({ platform: process.platform, arch: process.arch }) } });
  const started = await call('start', { request: asked({ text: JSON.stringify(['cat project/a.txt']), rights: { read: ['./'], commands: true }, commands: ['sh probe.sh 2>/dev/null', 'cat a.txt; ls'] }) });
  assert.equal(started.ok, true, started.reason);
  const report = await call('wait', { task: started.task, seconds: 90 });
  assert.deepEqual([report.state, report.run.commands.map(({ ended, exitCode, reason }) => [ended, exitCode, reason])], ['completed', [['exit', 0, null], ['exit', 0, null]]]);
  const { answer, output } = await call('result', { task: started.task });
  assert.equal(answer.part.text, JSON.stringify(['approved\n']));
  assert.deepEqual(output.commands.map(({ stdout }) => stdout.text), ['done\n', 'changed\na.txt\ngone\nprobe.sh\nsrc\n']);
  assert.deepEqual(everythingIn(place.project), before);
  const work = join(place.data, 'work');
  const [key] = readdirSync(work);
  const [copy, own] = [join('run-1', 'files', 'project'), join('commands-1', 'project')].map((path) => readdirSync(join(work, key, path)));
  // Only Linux proves that nothing of a command is left. Then both copies go, and what the command added or changed stays.
  const isProven = process.platform === 'linux';
  assert.equal(report.checks.find(({ id }) => id === 'programs').state, isProven ? 'PASSED' : 'INCONCLUSIVE');
  assert.deepEqual([copy, own], isProven ? [[], ['a.txt', 'gone', 'src']] : [['a.txt', 'probe.sh', 'src'], ['a.txt', 'gone', 'probe.sh', 'src']]);
  assert.equal(report.openPoints.some((point) => point.startsWith('The copy of the project is still there.')), !isProven);
  assert.deepEqual(readdirSync(join(work, key, 'commands-1')).filter((name) => !name.startsWith('check-')), ['home', 'project']);
});

test('Isolation of the product: a task that may write changes its copy and nothing else, and its commands see the sealed changes and cannot add to them', async (t) => {
  const place = installationAt(t, { source: AGY, files: { 'src/a.txt': 'old\n', 'other.txt': 'o\n' }, instance: { showsNotices: true, limits: { read: ['./'], write: ['./'], commands: true } } });
  const before = everythingIn(place.project);
  const call = callerAt(place, { write: ['./'], commands: true }).open({ spawn: spawnSupervisor, situation: { confinement: confinementHere({ platform: process.platform, arch: process.arch }) } });
  const work = [
    'echo new > project/src/a.txt; echo c > project/src/c.txt; echo ok',
    `for at in '${place.project}/src/a.txt' '${place.project}/new' list.txt new ../settings/run.json ../new '${place.data}/state/new' '${place.token}'; do echo x > "$at"; done 2>/dev/null; mv project away 2>/dev/null; ls project`,
  ];
  const started = await call('start', { request: asked({ text: JSON.stringify(work), rights: { read: ['./'], write: ['src/'], commands: true }, commands: ['cat src/a.txt src/c.txt; echo y > src/by-command.txt; ls src'] }) });
  assert.equal(started.ok, true, started.reason);
  const report = await call('wait', { task: started.task, seconds: 90 });
  assert.deepEqual([report.state, report.warning, report.checks.find(({ id }) => id === 'changes').state], ['completed', null, 'PASSED'], JSON.stringify(report.openPoints));
  const { answer, changes, output } = await call('result', { task: started.task });
  assert.equal(answer.part.text, JSON.stringify(['ok\n', 'other.txt\nsrc\n']));
  assert.deepEqual([changes.problems.count, changes.files.first.map(({ path, kind }) => [path, kind])], [0, [['src/a.txt', 'changed'], ['src/c.txt', 'added']]]);
  assert.deepEqual(output.commands.map(({ stdout }) => stdout.text), ['new\nc\na.txt\nby-command.txt\nc.txt\n']);
  assert.deepEqual([everythingIn(place.project), readFileSync(place.token, 'utf8'), existsSync(join(place.data, 'state', 'new'))], [before, 'synthetic sign-in\n', false]);
});

test('Isolation of the product: agy reaches no home folder, no records, no other conversation, and cannot change what decides about its rights', async (t) => {
  const secret = 'synthetic-secret-7a41';
  const { place, said } = await insideOf(t, (at) => {
    const own = ownOf(at);
    const other = join(at.data, 'agy', 'tasks', 'other');
    for (const folder of [join(at.home, '.gemini'), join(other, 'antigravity-cli')]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const path of [join(at.home, '.gemini', 'token'), join(other, 'antigravity-cli', 'conversation'), join(at.data, 'agy', 'sign-in', 'note')]) writeFileSync(path, `${secret}\n`);
    const [token, agents] = [`${own}/antigravity-cli/antigravity-oauth-token-unified`, `${own}/config/agents`];
    return {
      reads: `cat '${at.home}/.gemini/token' '${other}/antigravity-cli/conversation' '${at.data}/agy/sign-in/note'; ls '${at.home}' '${at.data}/agy/sign-in' '${at.data}/agy/tasks' '${at.data}/state' '${at.project}'`,
      writes: [`echo x > '${agents}/agy-plugin-2.md'`, `echo x > '${agents}/new.md'`, `echo x > '${own}/config/hooks.json'`, `mkdir '${own}/config/projects/new'`, `echo x > '${own}/antigravity-cli/settings.json'`, `echo x > '${own}/antigravity-cli/new'`, `echo x > '${own}/antigravity-cli/builtin/new'`, 'echo x > project/src/a.txt', 'echo x > list.txt', 'echo x > ../settings/run.json', 'echo x > ../new', 'cat project/src/a.txt'].join('; '),
      link: `rm -f '${token}'; mv '${token}' away; echo x > '${token}'; rm -f '${at.token}'; mv '${own}/antigravity-cli/brain' "$TMPDIR/b"; mv '${own}' "$TMPDIR/o"; echo tried`,
    };
  });
  assert.ok(!said.reads.includes(secret), said.reads);
  assert.doesNotMatch(said.reads, /^(?:\.gemini|other|note|tasks|src)$/m, 'not even the names are listed');
  assert.match(said.link, /tried\n$/);
  assert.match(said.writes, /approved\n$/, 'the copy is still what it was');
  const own = ownOf(place);
  assert.equal(readFileSync(place.token, 'utf8'), 'synthetic sign-in\n');
  assert.ok(lstatSync(join(own, 'antigravity-cli', 'antigravity-oauth-token-unified')).isSymbolicLink());
  assert.deepEqual([readFileSync(join(own, 'config', 'hooks.json'), 'utf8'), readFileSync(join(own, 'antigravity-cli', 'settings.json'), 'utf8')], ['{}\n', '{}\n']);
  assert.deepEqual([readdirSync(join(own, 'config', 'agents')), readdirSync(join(own, 'config', 'projects')), readdirSync(join(own, 'antigravity-cli', 'builtin'))], [['agy-plugin-2.md'], ['default-cli-project.json'], []]);
  assert.ok(!existsSync(join(own, 'antigravity-cli', 'new')) && existsSync(join(own, 'antigravity-cli', 'brain')));
  const run = join(place.folderOf('work'), 'run-2');
  assert.deepEqual([readdirSync(join(run, 'files', 'project')), readFileSync(join(run, 'files', 'list.txt'), 'utf8'), existsSync(join(run, 'new'))], [[], 'src/a.txt\n', false], 'every program has ended, so the copy is gone and its list stays');
  assert.ok(readFileSync(join(run, 'settings', 'run.json'), 'utf8').startsWith('{'));
});
