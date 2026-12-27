// SPDX-License-Identifier: Apache-2.0
/** @file Runs a task through the real supervisor and the isolation of the product, with a stand-in that tries from inside what agy must reach and what it must not. */

import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSupervisor } from '../../plugins/agy/scripts/lib/job-start.mjs';
import { installed } from '../start-stage.mjs';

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
  const path = join(draft.folderOf('state'), 'answer-2.json');
  const answer = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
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
      writes: [`echo x > '${agents}/agy-plugin-2.md'`, `echo x > '${agents}/new.md'`, `echo x > '${own}/config/hooks.json'`, `mkdir '${own}/config/projects/new'`, `echo x > '${own}/antigravity-cli/settings.json'`, `echo x > '${own}/antigravity-cli/new'`, `echo x > '${own}/antigravity-cli/builtin/new'`, 'echo x > project/src/a.txt', 'echo x > list.txt', 'echo x > ../settings/run.json', 'echo x > ../new'].join('; '),
      link: `rm -f '${token}'; mv '${token}' away; echo x > '${token}'; rm -f '${at.token}'; mv '${own}/antigravity-cli/brain' "$TMPDIR/b"; mv '${own}' "$TMPDIR/o"; echo tried`,
    };
  });
  assert.ok(!said.reads.includes(secret), said.reads);
  assert.doesNotMatch(said.reads, /^(?:\.gemini|other|note|tasks|src)$/m, 'not even the names are listed');
  assert.match(said.link, /tried\n$/);
  const own = ownOf(place);
  assert.equal(readFileSync(place.token, 'utf8'), 'synthetic sign-in\n');
  assert.ok(lstatSync(join(own, 'antigravity-cli', 'antigravity-oauth-token-unified')).isSymbolicLink());
  assert.deepEqual([readFileSync(join(own, 'config', 'hooks.json'), 'utf8'), readFileSync(join(own, 'antigravity-cli', 'settings.json'), 'utf8')], ['{}\n', '{}\n']);
  assert.deepEqual([readdirSync(join(own, 'config', 'agents')), readdirSync(join(own, 'config', 'projects')), readdirSync(join(own, 'antigravity-cli', 'builtin'))], [['agy-plugin-2.md'], ['default-cli-project.json'], []]);
  assert.ok(!existsSync(join(own, 'antigravity-cli', 'new')) && existsSync(join(own, 'antigravity-cli', 'brain')));
  const run = join(place.folderOf('work'), 'run-2');
  assert.deepEqual([readFileSync(join(run, 'files', 'project', 'src', 'a.txt'), 'utf8'), readFileSync(join(run, 'files', 'list.txt'), 'utf8'), existsSync(join(run, 'new'))], ['approved\n', 'src/a.txt\n', false]);
  assert.ok(readFileSync(join(run, 'settings', 'run.json'), 'utf8').startsWith('{'));
});
