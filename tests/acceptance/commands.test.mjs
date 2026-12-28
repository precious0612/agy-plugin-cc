// SPDX-License-Identifier: Apache-2.0
/** @file Checks the commands of a task from the outside: exactly the announced ones run, each once and in a copy of its own, and none runs without its right. */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { digestOf } from '../../plugins/agy/scripts/lib/canonical.mjs';
import { PLUGIN_ROOT, waitFor } from '../helpers.mjs';
import { asked, served } from '../operations-stage.mjs';
import { answering, seenBy } from '../run-stage.mjs';
import { situationOf } from '../start-stage.mjs';
import { everythingIn } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const RIGHTS = Object.freeze({ read: ['./'], commands: true });
const ALLOWED = Object.freeze({ files: { 'a.txt': 'approved\n' }, instance: { limits: RIGHTS }, standing: { commands: true } });

// A project with a script that notes each of its runs at a place that only the test knows, so nothing depends on what the plugin says.
const noting = (t, options = {}) => {
  const place = served(t, { ...ALLOWED, ...options });
  const path = join(place.base, 'noted');
  writeFileSync(join(place.project, 'note.sh'), `echo "$1" >> '${path}'\necho "said $1"\n`);
  return { ...place, noted: () => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []) };
};
const startsOf = (place) => { const { probes, lists, runs } = seenBy(place); return probes + lists + runs; };
const checkOf = (report, id) => report.checks.find((check) => check.id === id)?.state;
const ran = (command, exitCode) => ({ command, started: true, ended: 'exit', exitCode, reason: null });

test(nameOf('J2-01'), async (t) => {
  const place = noting(t);
  const before = everythingIn(place.project);
  const commands = ['sh note.sh one', 'echo two > a.txt; cat a.txt; echo bad >&2; exit 3', 'cat a.txt'];
  const report = await place.through({ rights: RIGHTS, commands });
  assert.deepEqual([report.state, report.run.commands], ['completed', [ran(commands[0], 0), ran(commands[1], 3), ran(commands[2], 0)]], 'a command that fails is a result and no failure of the task');
  assert.deepEqual([place.noted(), checkOf(report, 'commands'), report.openPoints.filter((point) => /command/.test(point))], [['one'], 'PASSED', []]);
  const { output, delivered } = await place.call('result', { task: report.task });
  assert.deepEqual(output.commands.map(({ stdout, stderr }) => [stdout.text, stderr.text, stdout.cut]), [['said one\n', '', false], ['two\n', 'bad\n', false], ['two\n', '', false]], 'the commands share their copy');
  // Neither the project nor what agy was shown changed, and agy learned nothing of the commands.
  assert.deepEqual(everythingIn(place.project), before);
  const work = join(place.data, 'work');
  assert.equal(readFileSync(join(work, readdirSync(work)[0], 'run-1', 'files', 'project', 'a.txt'), 'utf8'), 'approved\n');
  assert.deepEqual([seenBy(place).texts, delivered.tools], [['Say hello.'], ['read_file']]);
});

test('the answer is kept before the first command starts, and nothing about a command can take it away', async (t) => {
  const place = noting(t);
  const { task } = await place.submit({ rights: RIGHTS, commands: ['sh note.sh one; sleep 30', 'sh note.sh two'] });
  await waitFor(() => place.noted().length > 0);
  const during = await place.call('result', { task });
  assert.deepEqual([during.state, during.answer.isWhole, during.run.commands[0].started, checkOf(during, 'commands')], ['running', false, null, 'NOT_RUN']);
  assert.match(during.answer.part.text, /The loop condition/);
  await place.call('cancel', { task });
  const report = await place.call('wait', { task, seconds: 60 });
  // The answer was finished before the cancel. Only the commands were not, and the report says so.
  assert.deepEqual([report.state, report.run.commands.map(({ started, ended }) => [started, ended]), place.noted()], ['completed', [[true, 'cancel'], [false, null]], ['one']]);
  assert.deepEqual([checkOf(report, 'commands'), report.openPoints.filter((point) => /command/.test(point))], ['FAILED', ['1 of 2 announced commands were stopped before their own end.', '1 of 2 announced commands did not run: the command was cancelled before its start.']]);
  // Without what the commands left, the answer still counts, and nobody claims to know about them.
  const tasks = join(place.data, 'state', 'tasks');
  writeFileSync(join(tasks, readdirSync(tasks)[0], 'exchange', 'commands-1.json'), '{}');
  const without = await place.call('result', { task });
  assert.deepEqual([without.state, without.answer.isWhole, without.run.commands.map(({ started }) => started), without.output], ['completed', true, [null, null], null]);
  assert.deepEqual([checkOf(without, 'commands'), without.openPoints.includes('What became of the announced commands is not known.')], ['INCONCLUSIVE', true]);
});

test(nameOf('S3-06'), async (t) => {
  const place = noting(t);
  const commands = ['sh note.sh one', 'sh note.sh one', 'sh note.sh "two  three"'];
  const request = { task: { id: 'mine' }, rights: RIGHTS, commands };
  const seen = [];
  const say = async (text) => { seen.push([place.noted(), startsOf(place)]); return place.say(text); };
  const started = await place.submit(request, { say });
  assert.deepEqual([started.ok, seen], [true, [[[], 0]]], 'one notice, before anything started');
  const [files, ...lines] = place.said[0].split('\n');
  assert.match(files, /^agy reads a copy of project/);
  assert.deepEqual(lines.slice(0, 3), commands.map((command) => `Then runs offline in a copy: ${command}`));
  assert.match(lines[3], /, 40 min\. Starts now\.$/, 'the time counts agy and the commands');
  assert.deepEqual([started.announced.facts.commands.lines, started.announced.facts.commands.network], [commands, 'none']);
  assert.equal((await place.call('wait', { task: started.task, seconds: 60 })).state, 'completed');
  assert.deepEqual(place.noted(), ['one', 'one', 'two  three'], 'as often and in the order that was announced');
  const again = await place.submit(request);
  assert.deepEqual([again.isNew, again.state, place.noted().length, place.said.length], [false, 'completed', 3, 1]);
});

test(nameOf('S3-07'), async (t) => {
  const place = noting(t);
  const request = { task: { id: 'mine' }, rights: RIGHTS, commands: ['sh note.sh one'] };
  // A line that is added on the way to the program that runs it, with the old digest and with one that fits.
  const added = (grant, seal) => {
    const { form, ...rest } = JSON.parse(grant);
    const { digest, ...content } = { ...form, commands: [...form.commands, 'sh note.sh more'] };
    return `${JSON.stringify({ ...rest, form: { ...content, digest: seal ? digestOf(content) : digest } })}\n`;
  };
  for (const [id, seal] of [['kept', false], ['new', true]]) {
    const call = place.open({ spawn: (grant, options) => place.supervisor(added(grant, seal), options) });
    assert.equal((await call('start', { request: asked({ ...request, task: { id } }) })).ok, true);
    await new Promise((done) => setTimeout(done, 1500));
    assert.deepEqual([place.noted(), startsOf(place)], [[], 0], id);
  }
  // Another list is another request, which this attempt cannot become.
  assert.equal((await place.through(request)).state, 'completed');
  const announced = place.said.length;
  for (const commands of [['sh note.sh one', 'sh note.sh more'], ['sh note.sh more'], []]) {
    const { ok, code } = await place.submit({ ...request, commands });
    assert.deepEqual([ok, ['request_conflict', 'capability_unavailable'].includes(code)], [false, true], `${commands}: ${code}`);
  }
  assert.deepEqual([place.noted(), place.said.length], [['one'], announced]);
  // agy itself has no command at all. Its attempt ends the run, and then the announced ones do not start either.
  const strayed = noting(t, { script: answering("first(); process.stdin.resume(); emit({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' } }); setInterval(() => {}, 1000);") });
  const report = await strayed.through(request);
  assert.deepEqual([report.code, report.run.commands, strayed.noted()], ['foreign_step', [{ command: 'sh note.sh one', started: false, ended: null, exitCode: null, reason: 'no finished answer of agy was kept' }], []]);
  assert.deepEqual([checkOf(report, 'commands'), report.openPoints.includes('1 of 1 announced commands did not run: no finished answer of agy was kept.')], ['NOT_RUN', true]);
});

test(nameOf('S2-15'), async (t) => {
  const place = noting(t);
  const commands = ['sh note.sh one'];
  const codeOf = async (fields, call = place.call) => (await call('start', { request: asked(fields) })).code;
  assert.equal(await codeOf({ rights: { read: ['./'] }, commands }), 'invalid_request', 'a list without the right');
  assert.equal(await codeOf({ rights: RIGHTS }), 'capability_unavailable', 'the right without a list');
  assert.equal(await codeOf({ rights: { commands: true }, commands }), 'invalid_request', 'nothing to work in');
  assert.deepEqual([place.said, startsOf(place)], [[], 0]);
  // A conversation that began without the right does not get it later.
  assert.equal((await place.through({ task: { id: 'mine' }, rights: { read: ['./'] } })).state, 'completed');
  assert.equal(await codeOf({ task: { id: 'mine', attempt: 2 }, resume: 1, text: 'Go on.', rights: RIGHTS, commands }), 'resume_widens');
  // An installation that is only for reading.
  const reading = noting(t, { instance: { limits: { read: ['./'] } } });
  assert.equal(await codeOf({ rights: RIGHTS, commands }, reading.call), 'right_not_granted');
  assert.deepEqual([place.noted(), reading.noted(), reading.said, startsOf(reading)], [[], [], [], 0]);
});

test(nameOf('J2-02'), async (t) => {
  const place = noting(t, { standing: null });
  const request = { rights: RIGHTS, commands: ['sh note.sh one'] };
  const check = await place.call('check', { request: asked(request) });
  assert.deepEqual([check.wouldStart, check.refusal.code, check.grant.rights.needsApproval], [false, 'approval_required', ['commands']]);
  const refused = await place.submit(request);
  assert.deepEqual([refused.code, refused.reason, refused.remedy], [check.refusal.code, check.refusal.reason, check.refusal.remedy]);
  assert.match(refused.remedy, /administrator allow it in the field standing/, 'it names what is missing');
  assert.deepEqual([place.said, place.noted(), startsOf(place)], [[], [], 0], 'nobody is told of a start that cannot be');
  const { available, authorized, conditions } = (await place.call('describe', {})).abilities.find(({ name }) => name === 'commands');
  assert.deepEqual([available, authorized, conditions.some((condition) => /protected policy/.test(condition))], [true, 'after_approval', true]);
  const texts = readdirSync(join(PLUGIN_ROOT, 'commands')).map((name) => readFileSync(join(PLUGIN_ROOT, 'commands', name), 'utf8'));
  for (const text of [...texts, refused.remedy, refused.reason]) assert.doesNotMatch(text, /run (?:it|them|the commands?|the checks?) (?:yourself|instead)/i);
  // Where a protected policy accepts less than was asked, the task runs without its commands, and neither the notice nor the report claims them.
  const { binding } = situationOf(place);
  const narrower = { ...binding.instance, limits: { ...binding.instance.limits, commands: false }, policy: { ...binding.instance.policy, trusted: true, narrower: true } };
  const call = place.open({ situation: { binding: { ...binding, instance: narrower } } });
  const { task } = await call('start', { request: asked({ ...request, optional: ['commands'] }) });
  const report = await call('wait', { task, seconds: 60 });
  assert.deepEqual([report.state, report.run.commands, checkOf(report, 'commands'), place.noted()], ['completed', 'none', undefined, []]);
  assert.ok(report.openPoints.includes('The task ran without a part of these rights: commands.') && !place.said[0].includes('note.sh'));
});
