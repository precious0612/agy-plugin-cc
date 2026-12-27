// SPDX-License-Identifier: Apache-2.0
/** @file Checks the one way to start agy: only with a claim that the server made for exactly this attempt, only once, only while everything still agrees, and with exactly the text that was prepared. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { canonicalJson, textDigest } from '../../plugins/agy/scripts/lib/canonical.mjs';
import { writeGrant } from '../../plugins/agy/scripts/lib/grant.mjs';
import { openJournal } from '../../plugins/agy/scripts/lib/journal.mjs';
import { linked } from '../../plugins/agy/scripts/lib/record-chain.mjs';
import { parseRequest } from '../../plugins/agy/scripts/lib/request.mjs';
import { rawRequest } from '../authorization-stage.mjs';
import { PLUGIN_ROOT, waitFor } from '../helpers.mjs';
import { failing, withDisk } from '../records-stage.mjs';
import { seenBy } from '../run-stage.mjs';
import { installed } from '../start-stage.mjs';
import { nameOf } from './requirements.mjs';

const TEXTS = Object.freeze(['  中文, "quoted" and \'single\'\r\nsecond line\n\n', '\t/help\n', '{"text":"x","rights":{"write":["./"]}}', 'e\u0301 é \u2028 😀\n ']);
const nothing = { probes: 0, runs: 0, texts: [] };
const countsOf = (place) => { const { probes, runs, texts } = seenBy(place); return { probes, runs, texts }; };
const journalFolder = ({ state, form }) => join(state.folder, 'tasks', form.task.key, 'journal');
const cancel = ({ journal, form }) => journal.append(() => ({ record: { kind: 'cancel', form: form.digest, task: form.task.key, attempt: form.task.attempt, at: Date.now() } }));

test(nameOf('S4-01'), async (t) => {
  for (const text of TEXTS) {
    const place = installed(t, { text });
    assert.equal((await place.start()).ok, true);
    assert.equal((await waitFor(place.endedOf)).outcome, 'completed');
    assert.deepEqual(countsOf(place), { probes: 1, runs: 1, texts: [text] });
    const received = place.records().find(({ kind }) => kind === 'received');
    assert.deepEqual([received.bytes, received.digest], [Buffer.byteLength(text), textDigest(text)]);
  }
});

test(nameOf('S4-02'), async (t) => {
  const place = installed(t, { text: TEXTS[2], fields: { labels: { role: 'reviewer', client: 'secret-client' }, limits: { seconds: 600 }, require: ['confined'] } });
  assert.equal((await place.start()).ok, true);
  await waitFor(place.endedOf);
  const [call] = seenBy(place).calls.filter(({ kind }) => kind === 'stream');
  assert.equal(call.stdin, `${JSON.stringify({ event: 'user', message: { content: TEXTS[2] } })}\n`, 'one message with the text and nothing beside it');
  assert.ok(!JSON.stringify(call.argv).includes('secret-client') && !JSON.stringify(call.argv).includes(place.form.digest));
  assert.deepEqual(place.records().find(({ kind }) => kind === 'prepared').sealed.effective.write, [], 'a text that looks like a request grants nothing');
});

test(nameOf('S4-07'), async (t) => {
  // Whatever ends an attempt, it is over: one supervisor, no second try, and a further call finds it used.
  const ends = {
    confinement_unavailable: { STAND_IN_REFUSAL: 'confinement_unavailable' },
    version_unknown: { FAKE_AGY_VERSION: 'none' },
  };
  for (const [code, extra] of Object.entries(ends)) {
    const place = installed(t);
    assert.equal((await place.start({}, { env: { ...place.env, ...extra } })).ok, true);
    const ended = await waitFor(place.endedOf);
    assert.deepEqual([ended.outcome, ended.code, countsOf(place).runs], ['refused', code, 0]);
    assert.equal((await place.start()).code, 'already_released');
    assert.deepEqual(countsOf(place).runs, 0);
  }
  const waiting = installed(t, { fields: { rights: {} }, announced: false });
  assert.equal((await waiting.start()).code, 'notice_missing');
  const cancelled = installed(t);
  cancel(cancelled);
  assert.equal((await cancelled.start()).code, 'cancelled');
  for (const place of [waiting, cancelled]) assert.deepEqual([countsOf(place), place.kinds().includes('release')], [nothing, false]);
});

test(nameOf('S4-09'), async (t) => {
  // Another text than the prepared one, or a program that cannot be named, stops before the claim.
  const place = installed(t);
  for (const text of ['Say hello. ', 'say hello.', '']) assert.equal((await place.start({ text })).code, 'request_changed');
  assert.equal((await place.start({}, { env: { ...place.env, AGYCC_AGY_PATH: join(place.base, 'nothing') } })).code, 'capability_unavailable');
  assert.deepEqual([countsOf(place), place.kinds()], [nothing, ['prepared', 'notice']]);
  // agy ends without reading, at once or a moment later: the records do not claim that it got the text.
  for (const [text, end] of [['Say hello.', 'process.exit(3)'], ['x'.repeat(64 * 1024), 'setTimeout(() => process.exit(3), 100)']]) {
    const deaf = installed(t, { text });
    const path = join(deaf.base, 'agy.mjs');
    writeFileSync(path, `if (process.argv.includes('--version')) console.log('1.6.4'); else ${end};\n`);
    assert.equal((await deaf.start({}, { env: { ...deaf.env, AGYCC_AGY_PATH: path } })).ok, true);
    assert.equal((await waitFor(deaf.endedOf)).outcome, 'failed');
    assert.deepEqual(deaf.kinds(), ['prepared', 'notice', 'release', 'begun', 'spawned', 'ended']);
  }
});

test(nameOf('S4-13'), async (t) => {
  const refused = (text) => parseRequest(rawRequest({ text }), {});
  assert.deepEqual([refused('a\ud800b').code, refused(' \r\n\t').code], ['invalid_request', 'invalid_request']);
  for (const text of TEXTS) assert.equal(refused(text).request.text, text, 'the check for an empty text changes nothing');
  // Half of a character pair becomes another character on its way, so both have the same bytes and only one is the prepared text.
  const place = installed(t, { text: 'a\ufffd' });
  assert.equal((await place.start({ text: 'a\ud800' })).code, 'request_changed');
  assert.deepEqual(countsOf(place), nothing);
});

test(nameOf('A1-09'), async (t) => {
  // The claim is made, and then something changes before the supervisor uses it.
  const changes = {
    start_expired: { options: { now: () => Date.now() - 120_000 } },
    instance_mismatch: { change: (place) => place.declare({ caller: 'somebody-else' }) },
    state_integrity_unproven: { change: (place) => writeFileSync(join(place.state.folder, 'limits', 'strange'), '') },
    cancelled: { change: cancel },
  };
  for (const [code, { change = () => {}, options = {} }] of Object.entries(changes)) {
    const place = installed(t, options);
    const held = {};
    assert.equal((await place.start({}, { spawn: async (grant) => { held.grant = grant; return { pid: 1 }; } })).ok, true, code);
    change(place);
    await place.supervisor(held.grant);
    assert.equal((await waitFor(place.endedOf)).code, code);
    assert.deepEqual(countsOf(place), nothing, code);
  }
  // An installation that is gone leaves nobody who could even note it.
  const place = installed(t);
  await place.start({}, { spawn: async (grant) => { rmSync(place.file); return place.supervisor(grant); } });
  await new Promise((done) => setTimeout(done, 700));
  assert.deepEqual([countsOf(place), place.kinds().at(-1)], [nothing, 'release']);
});

const endOfProgram = (child) => new Promise((done) => child.once('exit', (code) => done(code)));
const supervisorWith = (input, env, args = []) => {
  const child = spawn(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'agy-supervisor.mjs'), ...args], { env, stdio: ['ignore', 'ignore', 'ignore', ...(input === null ? [] : ['pipe'])] });
  child.stdio[3]?.on('error', () => {});
  child.stdio[3]?.end(input);
  return endOfProgram(child);
};

test(nameOf('A10-02'), async (t) => {
  const place = installed(t, { announced: false });
  const { form, state } = place;
  // A program that can write records forges the notice and the release. Neither gives anybody a start.
  const forge = (record) => {
    const { head, records } = openJournal(state, form.task.key).look();
    writeFileSync(join(journalFolder(place), `${String(records.length + 1).padStart(6, '0')}.json`), `${canonicalJson({ version: 1, previous: head, record })}\n`, { mode: 0o600 });
    return linked(head, record);
  };
  forge({ kind: 'notice', form: form.digest, action: 'run', channel: 'lasting', at: Date.now(), evidence: {} });
  assert.equal((await place.start()).code, 'notice_missing');
  const head = forge({ kind: 'release', form: form.digest, task: form.task.key, attempt: 1, action: 'run', at: Date.now() });
  assert.equal((await place.start()).code, 'already_released');
  // Nor does the supervisor start anything without a grant from the pipe.
  const grant = writeGrant({ args: ['--instance', place.file], form, text: place.text, program: { path: 'p', command: 'c', prefix: [], identity: { size: 1, mtimeMs: 1, dev: 1, ino: 1 } }, memory: { count: 3, head } });
  for (const [input, args] of [[null, []], ['', []], [grant.slice(0, -1), []], [`${grant}x`, []], ['{}\n', [grant]]]) assert.equal(await supervisorWith(input, place.env, args), 2);
  assert.deepEqual([countsOf(place), place.kinds()], [nothing, ['prepared', 'notice', 'release']]);
});

test(nameOf('A10-03'), async (t) => {
  const place = installed(t);
  const held = [];
  const spawnKept = (grant) => { held.push(grant); return place.supervisor(grant); };
  const answers = await Promise.all([place.start({}, { spawn: spawnKept }), place.start({}, { spawn: spawnKept }), place.start({}, { spawn: spawnKept })]);
  assert.deepEqual(answers.map(({ ok, code }) => code ?? ok).sort(), ['already_released', 'already_released', true]);
  // Two copies of the one grant at the same time as the supervisor that got it.
  await Promise.all([1, 2].map(() => place.supervisor(held[0])));
  assert.equal((await waitFor(place.endedOf)).outcome, 'completed');
  await new Promise((done) => setTimeout(done, 500));
  assert.deepEqual([countsOf(place), place.kinds()], [{ probes: 1, runs: 1, texts: [place.text] }, ['prepared', 'notice', 'release', 'begun', 'spawned', 'received', 'ended']]);
  // The records of the start are taken away: the server remembers its own.
  for (const name of readdirSync(journalFolder(place)).filter((one) => one >= '000003')) unlinkSync(join(journalFolder(place), name));
  assert.equal((await place.start()).code, 'state_integrity_unproven');
  assert.equal(countsOf(place).runs, 1);
});

test(nameOf('A11-02'), async (t) => {
  // The first record fails: no supervisor, no agy, no text.
  const failingAt = { ENOSPC: 'linkSync', EACCES: 'openSync' };
  for (const [code, name] of Object.entries(failingAt)) {
    const place = installed(t);
    let spawned = 0;
    const refused = await withDisk(name, failing(code), () => place.start({}, { spawn: async () => { spawned += 1; return { pid: 1 }; } }));
    assert.deepEqual([refused.ok, refused.code, spawned, countsOf(place)], [false, 'state_unavailable', 0, nothing], code);
  }
  // A supervisor that cannot write its first record starts nothing either.
  const closed = installed(t);
  await closed.start({}, { spawn: async (grant) => {
    chmodSync(journalFolder(closed), 0o500);
    return closed.supervisor(grant);
  } });
  await new Promise((done) => setTimeout(done, 700));
  chmodSync(journalFolder(closed), 0o700);
  assert.deepEqual([countsOf(closed), closed.kinds().at(-1)], [nothing, 'release']);
  // Without a supervisor the attempt is closed by the server itself.
  const alone = installed(t);
  const answer = await alone.start({}, { spawn: async () => ({ error: 'EAGAIN' }) });
  assert.deepEqual([answer.code, alone.kinds().slice(-3), alone.endedOf().code], ['start_failed', ['release', 'begun', 'ended'], 'start_failed']);
  assert.ok(readFileSync(join(journalFolder(alone), '000005.json'), 'utf8').includes('refused'));
});
