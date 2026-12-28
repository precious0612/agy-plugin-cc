// SPDX-License-Identifier: Apache-2.0
/** @file Checks what is refused before the right to start is given, what a supervisor does with that right, what it keeps, and how it names an end. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { readGrant } from '../plugins/agy/scripts/lib/grant.mjs';
import { spawnSupervisor } from '../plugins/agy/scripts/lib/job-start.mjs';
import { boundsOf, endOf, supervise } from '../plugins/agy/scripts/lib/job-supervisor.mjs';
import { refuse } from '../plugins/agy/scripts/lib/refusal.mjs';
import { note } from '../plugins/agy/scripts/lib/space.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
import { addObject } from '../plugins/agy/scripts/lib/task-objects.mjs';
import { answerOf, copyAt, logOf, objectPlace, resultsOf, runOf } from '../plugins/agy/scripts/lib/task-places.mjs';
import { STAND_IN } from './executor-stage.mjs';
import { alive, makeTempDir, runNode, waitFor } from './helpers.mjs';
import { FAST, NEEDS_LIST, OPEN, seenBy } from './run-stage.mjs';
import { installed, situationOf } from './start-stage.mjs';
import { filesBelow } from './view-stage.mjs';

// Claims a start and keeps the grant, so that a supervisor of the test can use it inside this process.
const claimed = async (place, job = {}, port = {}) => {
  const held = {};
  const answer = await place.start(job, { ...port, spawn: async (grant) => { held.grant = grant; return { pid: 1 }; } });
  assert.equal(answer.ok, true, answer.reason);
  return readGrant(Buffer.from(held.grant));
};
const use = (place, grant, port = {}) => supervise(grant, {
  situation: situationOf(place), isolate: async () => OPEN, env: place.env, boundsFor: () => bounds('read', { shorter: FAST }), ...port,
});
const countsOf = (place) => { const { probes, lists, runs, texts } = seenBy(place); return [probes, lists, runs, texts]; };
const objectsOf = (place) => Object.fromEntries(place.journal.look().view.objects.map(({ path, state }) => [path, state]));

test('a fault that nobody expects while the commands run leaves the answer and the end of agy as they are', async (t) => {
  const place = installed(t, { files: { 'a.txt': 'approved\n' }, instance: { limits: { read: ['./'], commands: true } }, fields: { rights: { read: ['./'], commands: true }, commands: ['cat a.txt'] } });
  assert.equal(place.journal.append(() => ({ record: { kind: 'approval', form: place.form.digest, action: 'run', source: 'native_prompt', at: Date.now() } })).ok, true);
  const grant = await claimed(place);
  const confinement = { check: async () => ({ ok: true }), provider: () => { throw new Error('unexpected'); } };
  assert.deepEqual(await use(place, grant, { batch: { confinement } }), { isUsed: true, outcome: 'completed', code: 'ok' });
  assert.match(place.answer().report.facts.responseText, /The loop condition/);
  assert.equal(objectsOf(place)['answer-1.json'], 'sealed');
  assert.deepEqual(filesBelow(copyAt(place.state, place.form.task.key, 1)), ['a.txt'], 'nobody knows what became of the commands, so the copy stays');
});

test('what this version cannot do, and what does not fit any more, is refused before the right to start is given', async (t) => {
  const place = installed(t);
  const { form } = place;
  const without = async (job, port) => {
    const { ok, code } = await place.start(job, port);
    assert.deepEqual([ok, place.kinds()], [false, ['prepared', 'notice']], code);
    return code;
  };
  assert.equal(await without({ situation: { ...place.situation, isGuarded: false } }), 'instance_unbound', 'a server into which somebody could load code');
  assert.equal(await without({ situation: { ...place.situation, confinement: refuse('confinement_unavailable', 'r') } }), 'confinement_unavailable');
  for (const texts of [{ context: 'added' }, { outputSchema: '{}' }]) assert.equal(await without({ texts: { text: place.text, context: null, outputSchema: null, ...texts } }), 'request_changed');
  assert.equal(await without({ form: { ...form, effective: { ...form.effective, read: ['./'] } } }), 'view_unavailable', 'a task with files needs a project');
  assert.equal(await without({ form: { ...form, effective: { ...form.effective, write: ['src/'] } } }), 'invalid_request', 'nobody changes what the task does not see');
  for (const right of [{ domains: ['docs.example.com'] }, { webSearch: true }, { connectors: true }, { subagents: true }, { extensions: true }, { commands: true }]) assert.equal(await without({ form: { ...form, effective: { ...form.effective, ...right } } }), 'capability_unavailable', JSON.stringify(right));
  assert.equal(await without({}, { env: { ...place.env, AGYCC_DELEGATED: '1' } }), 'right_not_granted');
  const proxied = await place.start({}, { env: { ...place.env, HTTPS_PROXY: 'http://u:synthetic@proxy.example' } });
  assert.deepEqual([proxied.code, proxied.reason.includes('HTTPS_PROXY'), JSON.stringify(proxied).includes('synthetic')], ['proxy_unusable', true, false]);
  assert.equal(await without({ situation: { ...place.situation, binding: refuse('instance_unbound', 'r') } }), 'instance_unbound');
  assert.equal(await without({ form: place.formOf({ text: 'Another one.' }), text: 'Another one.' }), 'request_changed');
  place.declare({ caller: 'somebody-else' });
  assert.equal(await without({ situation: situationOf(place) }), 'instance_mismatch');
  place.declare({ agyPath: join(place.base, 'nothing', 'agy') });
  assert.equal(await without({ situation: situationOf(place) }), 'agy_missing');
  // Without a sign-in of its own, or with a link in its place, nothing starts.
  const outside = join(place.base, 'elsewhere');
  renameSync(place.token, outside);
  assert.equal(await without({}), 'sign_in_needed');
  symlinkSync(outside, place.token);
  assert.equal(await without({}), 'sign_in_needed');
  assert.deepEqual([seenBy(place).probes, seenBy(place).runs], [0, 0]);
});

test('a completed run leaves its whole answer as a sealed object, and its folder stays open while something may still write', async (t) => {
  const place = installed(t);
  assert.deepEqual(await use(place, await claimed(place)), { isUsed: true, outcome: 'completed', code: 'ok' });
  const { version, end, given, report } = place.answer();
  assert.deepEqual([version, end, report.state, report.version, report.stop], [1, { outcome: 'completed', code: 'ok' }, 'ran', '1.6.4', null]);
  assert.match(report.facts.response, /The loop condition/);
  assert.deepEqual([given.text, given.tools, given.project, given.isolation], [place.form.input.text, ['read_file'], null, { provider: 'none', limits: [] }]);
  assert.deepEqual(objectsOf(place), { 'run-1': report.writers === 'stopped' ? 'sealed' : 'created', 'answer-1.json': 'sealed', 'agy-1.txt': 'sealed' });
});

test('a run that never happened leaves an answer that says so, with the reason, and no open object', async (t) => {
  const place = installed(t, { extra: { FAKE_AGY_VERSION: 'none' } });
  assert.deepEqual(await use(place, await claimed(place)), { isUsed: true, outcome: 'refused', code: 'version_unknown' });
  assert.deepEqual(objectsOf(place), { 'run-1': 'sealed', 'answer-1.json': 'sealed', 'agy-1.txt': 'sealed' });
  const unproven = installed(t);
  const refusal = { ok: false, code: 'confinement_unavailable', reason: 'the program can signal the component', remedy: 'r' };
  assert.equal((await use(unproven, await claimed(unproven), { isolate: async () => refusal })).code, 'confinement_unavailable');
  assert.deepEqual(unproven.answer(), { version: 1, end: { outcome: 'refused', code: refusal.code }, given: null, report: { state: 'refused', code: refusal.code, reason: refusal.reason, remedy: 'r' } });
});

test('a copy of the project that no program works in goes, unless the answer with its list could not be kept', async (t) => {
  const refusal = { ok: false, code: 'confinement_unavailable', reason: 'r', remedy: 'r' };
  const options = { files: { 'src/a.txt': 'x', 'b.txt': 'y' }, fields: { rights: { read: ['./'] } } };
  const copyOf = (place) => { const files = join(objectPlace(place.state, place.form.task.key, runOf(1)), 'files'); return [filesBelow(join(files, 'project')), readFileSync(join(files, 'list.txt'), 'utf8')]; };
  const list = 'b.txt\nsrc/a.txt\n';
  const refused = installed(t, options);
  assert.equal((await use(refused, await claimed(refused), { isolate: async () => refusal })).code, refusal.code);
  assert.deepEqual([copyOf(refused), objectsOf(refused)], [[[], list], { 'run-1': 'sealed', 'answer-1.json': 'sealed', 'agy-1.txt': 'sealed', 'check-1.json': 'sealed' }]);
  const unkept = installed(t, options);
  const isolate = async () => { chmodSync(objectPlace(unkept.state, unkept.form.task.key, answerOf(1)), 0o400); return refusal; };
  if (process.getuid() !== 0) {
    assert.equal((await use(unkept, await claimed(unkept), { isolate })).code, 'answer_not_kept');
    assert.deepEqual([copyOf(unkept), objectsOf(unkept)], [[['b.txt', 'src/a.txt'], list], { 'run-1': 'sealed', 'answer-1.json': 'created', 'agy-1.txt': 'sealed', 'check-1.json': 'sealed' }]);
  }
});

test('the log is kept also when somebody takes the last room during the run', async (t) => {
  const place = installed(t, { mode: 'F-log-writer' });
  const isolate = async () => { note(place.state, { task: 'f'.repeat(64), object: 'f'.repeat(16), bytes: 2 ** 40, entries: 1, stage: 'sealed' }); return OPEN; };
  assert.equal((await use(place, await claimed(place), { isolate })).code, 'ok');
  assert.match(readFileSync(objectPlace(place.state, place.form.task.key, logOf(1)), 'utf8'), /signed in/);
});

test('the announced commands have room beside a project with many files', NEEDS_LIST, async (t) => {
  const files = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`f${index}.txt`, 'x']));
  const place = installed(t, { files, instance: { limits: { read: ['./'], commands: true } }, fields: { rights: { read: ['./'], commands: true }, commands: ['ls | wc -l'] } });
  assert.equal(place.journal.append(() => ({ record: { kind: 'approval', form: place.form.digest, action: 'run', source: 'native_prompt', at: Date.now() } })).ok, true);
  assert.equal((await use(place, await claimed(place), { batch: { confinement: STAND_IN } })).code, 'ok');
  const [result] = JSON.parse(readFileSync(objectPlace(place.state, place.form.task.key, resultsOf(1)), 'utf8'));
  assert.deepEqual([result.started, result.stdout?.text.trim()], [true, '1000'], result.reason);
});

test('a lack of space refuses the start and never costs an answer that the model already gave', async (t) => {
  const place = installed(t);
  // The room was there when the server looked, and somebody else takes it before the supervisor comes.
  const grant = await claimed(place);
  const taken = addObject(place.state, place.journal, { class: 'run', path: 'earlier', shape: 'tree', bytes: 200 * 1024 * 1024, entries: 1 }, { now: Date.now });
  assert.equal(taken.ok, true);
  assert.deepEqual([(await use(place, grant)).code, countsOf(place)], ['quota_exceeded', [0, 0, 0, []]]);
});

test('a grant that cannot be used leaves no record, and one that was used is used up', async (t) => {
  const place = installed(t);
  const grant = await claimed(place);
  assert.deepEqual(await use(place, grant, { situation: { ...place.situation, binding: refuse('instance_unbound', 'r') } }), { isUsed: false, code: 'instance_unbound' });
  const aside = `${place.state.folder}-aside`;
  renameSync(place.state.folder, aside);
  assert.equal((await use(place, grant)).isUsed, false);
  assert.equal(existsSync(place.state.folder), false, 'a supervisor creates no state');
  renameSync(aside, place.state.folder);
  assert.equal(place.kinds().at(-1), 'release');
  assert.equal((await use(place, grant)).outcome, 'completed');
  assert.deepEqual(await use(place, grant), { isUsed: false, code: 'record_conflict' });
  assert.equal(seenBy(place).runs, 1);
});

test('each attempt stands on its own claim', async (t) => {
  let shift = -120_000;
  const place = installed(t, { now: () => Date.now() + shift });
  assert.equal((await use(place, await claimed(place))).code, 'start_expired');
  shift = 0;
  const second = place.formOf({ task: { id: 'task-1', attempt: 2 } });
  place.prepare(second);
  assert.equal((await use(place, await claimed(place, { form: second }))).outcome, 'completed');
  assert.deepEqual([place.endedOf(1).code, place.endedOf(2).code, seenBy(place).runs], ['start_expired', 'ok', 1]);
});

test('what changes after the right to start was given still refuses before agy starts', async (t) => {
  const changes = {
    limit_unknown: ({ home }) => { mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true }); writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{'); },
    view_unavailable: ({ project, home }) => { rmSync(join(project, 'src'), { recursive: true }); symlinkSync(home, join(project, 'src')); },
    sign_in_needed: ({ token }) => rmSync(token),
  };
  for (const [code, change] of Object.entries(changes)) {
    const place = installed(t, { files: { 'src/a.txt': 'x' }, fields: { rights: { read: ['src/'] } } });
    const grant = await claimed(place);
    change(place);
    assert.deepEqual([await use(place, grant), countsOf(place), place.answer().report.code], [{ isUsed: true, outcome: 'refused', code }, [0, 0, 0, []], code]);
  }
});

test('whatever goes wrong around a run is noted as its end', async (t) => {
  const taken = (one) => (place) => addObject(place.state, place.journal, { ...one, bytes: 1, entries: 1 }, { now: Date.now });
  const cases = [
    [taken(runOf(1)), 'refused', 'record_conflict', 0],
    [taken(answerOf(1)), 'refused', 'record_conflict', 0],
    [taken(logOf(1)), 'refused', 'record_conflict', 0],
  ];
  for (const [prepare, outcome, code, runs] of cases) {
    const place = installed(t);
    assert.equal(prepare(place).ok, true);
    assert.deepEqual([await use(place, await claimed(place)), seenBy(place).runs], [{ isUsed: true, outcome, code }, runs]);
    // Whatever the attempt itself had begun is closed again, so that nothing keeps the room of a whole run.
    const [begun, ...own] = place.journal.look().view.objects;
    assert.deepEqual([begun.state, own.map((one) => one.state)], ['created', own.map(() => 'sealed')], begun.path);
  }
  const closed = installed(t);
  const isolate = async () => { chmodSync(objectPlace(closed.state, closed.form.task.key, answerOf(1)), 0o400); return OPEN; };
  if (process.getuid() !== 0) assert.deepEqual([await use(closed, await claimed(closed), { isolate }), seenBy(closed).runs], [{ isUsed: true, outcome: 'failed', code: 'answer_not_kept' }, 1]);
  const place = installed(t);
  const grant = await claimed(place);
  await assert.rejects(use(place, grant, { isolate: async () => { throw new Error('broken'); } }), /broken/);
  assert.deepEqual([place.endedOf().outcome, place.endedOf().code], ['failed', 'supervisor_error']);
});

test('a cancel or damaged records during a run end it', async (t) => {
  const during = async (change) => {
    const place = installed(t, { fixture: '1.5.25/B-e25-quiet', mode: 'B-script' });
    const grant = await claimed(place);
    const end = use(place, grant);
    assert.ok(await waitFor(() => place.kinds().includes('received')));
    change(place);
    return { end: await end, place };
  };
  const cancelled = await during(({ journal, form }) => journal.append(() => ({ record: { kind: 'cancel', form: form.digest, task: form.task.key, attempt: 1, at: Date.now() } })));
  assert.deepEqual([cancelled.end.outcome, cancelled.place.endedOf().code], ['cancelled', 'cancelled']);
  const lost = await during(({ state, form }) => writeFileSync(join(state.folder, 'tasks', form.task.key, 'journal', 'strange'), ''));
  // The end is known here, but the damaged records cannot take it.
  assert.deepEqual(lost.end, { isUsed: true, outcome: 'failed', code: 'end_not_recorded' });
});

test('an end is named by what decided it, and a stop after the result does not take the result back', () => {
  const fine = { exit: { code: 0, signal: null }, resultStatus: 'success', finishedReason: null, agyError: null, denials: [], structuredOutput: null, response: 'An answer.' };
  const ran = (fields = {}) => ({ state: 'ran', stop: null, foreign: null, facts: fine, startup: { matches: [] }, billing: { failureClass: null }, ...fields });
  const signedOut = { startup: { matches: [{ failureClass: 'auth_required' }] } };
  const spent = { billing: { failureClass: 'quota_exhausted' } };
  const failing = { ...fine, exit: { code: 1, signal: null }, resultStatus: null };
  const stopped = (trigger, phase = 'after_prompt') => ran({ stop: { trigger, phase } });
  const rows = [
    [{ state: 'cancelled', code: 'cancelled' }, 'cancelled', 'cancelled'], [{ state: 'lost', code: 'records_lost' }, 'refused', 'records_lost'], [{ state: 'refused', code: 'binary_changed' }, 'refused', 'binary_changed'],
    [stopped('cancel'), 'cancelled', 'cancelled'], [stopped('startup', 'before_prompt'), 'stopped', 'startup_timeout'], [stopped('root_vanished'), 'stopped', 'records_lost'], [stopped('workspace_removed'), 'stopped', 'folder_lost'], [stopped('stalled'), 'stopped', 'stalled'],
    [stopped('result_wait', 'after_result'), 'completed', 'ok'], [stopped('cancel', 'after_result'), 'completed', 'ok'],
    [{ ...stopped('result_wait', 'after_result'), facts: { ...fine, exit: { code: null, signal: 'SIGKILL' } } }, 'completed', 'ok'], [{ ...stopped('result_wait', 'after_result'), facts: { ...fine, resultStatus: 'error' } }, 'failed', 'agent_error'],
    [ran({ facts: { ...fine, pluginStop: { reason: 'cancelled' } } }), 'cancelled', 'cancelled'], [ran({ facts: { ...fine, pluginStop: { reason: 'binary_changed' } } }), 'refused', 'binary_changed'],
    [ran(), 'completed', 'ok'], [ran({ facts: { ...fine, exit: { code: 3, signal: null } } }), 'failed', 'agent_error'],
  ];
  // What agy says about its account names the cause where the end has none of its own, and only there.
  const caused = [
    [ran({ facts: failing, ...signedOut }), 'failed', 'auth_required'], [ran({ facts: failing, ...signedOut, ...spent }), 'failed', 'quota_exhausted'], [{ ...stopped('startup', 'before_prompt'), ...signedOut }, 'stopped', 'auth_required'],
    [{ ...stopped('stalled'), ...spent }, 'stopped', 'stalled'], [{ ...stopped('cancel'), ...spent }, 'cancelled', 'cancelled'], [ran(spent), 'completed', 'ok'], [ran({ foreign: 'run_command', ...spent }), 'stopped', 'foreign_step'],
    [ran({ facts: { ...failing, conversationNotFound: true }, ...signedOut }), 'failed', 'conversation_not_found'], [ran({ facts: { ...fine, response: ' \n' } }), 'failed', 'no_answer'], [ran({ facts: { ...fine, response: null }, ...spent }), 'failed', 'quota_exhausted'], [ran({ facts: { ...fine, response: '', structuredOutput: { a: 1 } } }), 'completed', 'ok'],
  ];
  for (const [report, outcome, code] of [...rows, ...caused]) assert.deepEqual(endOf(report), { outcome, code }, JSON.stringify(report));
  const schema = { type: 'object', required: ['a'], properties: { a: { type: 'string' } } };
  assert.deepEqual([{ a: 'x' }, { a: 1 }, null].map((structuredOutput) => endOf(ran({ facts: { ...fine, structuredOutput } }), schema).code), ['ok', 'schema_invalid', 'schema_invalid']);
});

test('a caller can make the time of a run shorter, never longer', () => {
  const timeFor = (seconds) => boundsOf({ limits: { seconds } }).printTimeout;
  assert.deepEqual([timeFor(undefined), timeFor(600), timeFor(86_400)], ['27m', '7m', '27m']);
});

test('the starter goes on when its supervisor ends at once, and does not wait for one that works', async (t) => {
  const dir = makeTempDir(t);
  const [quits, stays, starter] = ['quits', 'stays', 'starter'].map((name) => join(dir, `${name}.mjs`));
  writeFileSync(quits, 'process.exit(0);\n');
  const { pid } = await spawnSupervisor('x'.repeat(4 << 20), { env: process.env, entry: quits });
  assert.ok(Number.isInteger(pid));
  writeFileSync(stays, 'setTimeout(() => {}, 60000);\n');
  writeFileSync(starter, `import { spawnSupervisor } from ${JSON.stringify(new URL('../plugins/agy/scripts/lib/job-start.mjs', import.meta.url).href)};\nconsole.log((await spawnSupervisor('x', { env: process.env, entry: ${JSON.stringify(stays)} })).pid);\n`);
  const { status, stdout } = runNode(starter, [], { timeout: 20_000 });
  const left = Number(stdout);
  assert.deepEqual([status, alive(left)], [0, true]);
  process.kill(left, 'SIGKILL');
});
