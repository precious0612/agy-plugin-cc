// SPDX-License-Identifier: Apache-2.0
/** @file Checks the rules of each channel for notices, which hosts get one, and that no other module knows them. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostInstance, parseInstance } from '../plugins/agy/scripts/lib/instance.mjs';
import { REPEATED_PROGRESS, channelsOf } from '../plugins/agy/scripts/lib/notice-channels.mjs';
import { mayRelease } from '../plugins/agy/scripts/lib/release-rule.mjs';
import { ALL_RIGHTS, NOW, approvalOf, chainOf, momentOf, noticeFor, sealedOf } from './authorization-stage.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';

const TERMINAL = Object.freeze({ client: 'claude-code', surface: 'terminal' });
const evidenceOf = (fields = {}) => ({ firstAt: NOW - 3000, lastAt: NOW - 1000, messages: 3, ...fields });
// A notice as the terminal of Claude Code needs it: three messages over two seconds.
const terminalNotice = (form, evidence = {}, fields = {}) => noticeFor(form, { channel: 'repeated_progress', at: NOW - 1000, evidence: evidenceOf(evidence), ...fields });
const released = (form, records, moment = {}) => mayRelease(form, 'run', chainOf(records), momentOf({ channels: channelsOf(TERMINAL), ...moment }));

test('in the terminal of Claude Code a notice counts as before: often enough, long enough and recent', () => {
  const form = sealedOf();
  const withNotice = (evidence, fields) => released(form, [terminalNotice(form, evidence, fields)]).ok;
  assert.equal(withNotice({}), true);
  assert.equal(withNotice({ lastAt: NOW }, { at: NOW }), true);
  assert.equal(withNotice({ firstAt: NOW - 60_000, lastAt: NOW - 10_000 }, { at: NOW - 10_000 }), true, 'ten seconds old');
  assert.equal(withNotice({ lastAt: NOW - 1500 }), true, 'one and a half seconds apart');
  const useless = [
    [{ firstAt: NOW - 2999 }], [{ messages: 2 }], [{ lastAt: NOW - 3000 }], [{ lastAt: NOW - 1501 }], [{ firstAt: NOW - 60_000, lastAt: NOW - 10_001 }], [{ firstAt: NOW - 4000, lastAt: NOW - 5000 }],
    // The record says that the notice was complete before its last message was sent.
    [{ lastAt: NOW }], [{ lastAt: NOW + 1 }], [{ lastAt: NOW + 1 }, { at: NOW + 1 }],
  ];
  for (const [evidence, fields] of useless) assert.equal(withNotice(evidence, fields), false, JSON.stringify([evidence, fields]));
  for (const name of ['firstAt', 'lastAt', 'messages']) {
    const { [name]: _, ...rest } = evidenceOf();
    assert.equal(released(form, [noticeFor(form, { channel: 'repeated_progress', evidence: rest })]).ok, false, `without ${name}`);
  }
  assert.deepEqual([REPEATED_PROGRESS.leadMs, REPEATED_PROGRESS.messages, REPEATED_PROGRESS.spreadMs, REPEATED_PROGRESS.freshMs, REPEATED_PROGRESS.level], [3000, 3, 1500, 10_000, 'channel_emitted']);
});

// A clock that only moves when somebody waits, and a client that takes the first `most` messages.
const showing = ({ most = Infinity, late = 0 } = {}) => {
  const said = [];
  let time = NOW;
  return {
    said,
    say: async (text) => { time += late; said.push({ text, at: time }); return said.length <= most; },
    now: () => time,
    // A timer of the system can end a moment too early.
    pause: async (ms) => { time += Math.max(1, ms - 1); },
  };
};

test('each channel shows its notice so that its own rule counts it at once, and a message that is lost counts for nothing', async () => {
  const form = sealedOf();
  for (const [name, host, messages] of [['repeated_progress', TERMINAL, 3], ['declared_progress', { client: null, surface: 'declared' }, 1]]) {
    const channels = channelsOf(host);
    const stage = showing();
    const shown = await channels[name].show(['line one', 'line two'], stage);
    assert.deepEqual(stage.said.map(({ text }) => text), Array(messages).fill('line one\nline two'), name);
    assert.equal(mayRelease(form, 'run', chainOf([noticeFor(form, { channel: name, ...shown })]), momentOf({ channels, now: stage.now() })).ok, true, name);
    for (let most = 0; most < messages; most += 1) assert.equal(await channels[name].show(['x'], showing({ most })), null, `${name} after ${most} messages`);
  }
  // The first message counts from when it was out, not from when it was tried.
  const slow = showing({ late: 2500 });
  const { evidence } = await REPEATED_PROGRESS.show(['x'], slow);
  assert.ok(evidence.firstAt >= slow.said[0].at && slow.now() - evidence.firstAt >= REPEATED_PROGRESS.leadMs);
});

test('in the terminal a person can take their time after the notice, and the start needs a fresh one', () => {
  const form = sealedOf({ rights: { write: ['src/'] } });
  const codeOf = (records) => released(form, records).code ?? 'ok';
  const earlier = (seconds, evidence = {}) => terminalNotice(form, { firstAt: NOW - (seconds + 3) * 1000, lastAt: NOW - (seconds + 1) * 1000, ...evidence }, { at: NOW - seconds * 1000 });
  const at = (seconds) => approvalOf(form, { at: NOW - seconds * 1000 });
  assert.equal(codeOf([earlier(5), at(4)]), 'ok');
  assert.equal(codeOf([earlier(60), at(36)]), 'notice_missing', 'approved, and the notice has gone since');
  for (const seconds of [59, 36, 1]) assert.equal(codeOf([earlier(60), at(seconds), terminalNotice(form)]), 'ok', `approved ${60 - seconds} s after the notice`);
  assert.equal(codeOf([earlier(60, { messages: 2 }), at(36), terminalNotice(form)]), 'approval_required', 'the first notice was not complete');
  assert.equal(codeOf([earlier(60, { lastAt: NOW - 62_000 }), at(36), terminalNotice(form)]), 'approval_required', 'its messages came as one burst');
  assert.equal(codeOf([at(5), terminalNotice(form)]), 'approval_required');
});

test('a question that a person answered counts at once, for a moment, and opens nothing without the approval', async () => {
  const form = sealedOf({ rights: { write: ['src/'] } });
  const shown = await channelsOf(TERMINAL).native_question.show(['line'], showing());
  const [notice, approval] = [noticeFor(form, { channel: 'native_question', ...shown }), approvalOf(form, { at: NOW })];
  assert.equal(released(form, [notice, approval]).ok, true);
  assert.equal(released(form, [notice]).code, 'approval_required');
  assert.equal(released(form, [notice, approval], { now: NOW + 10_000 }).ok, true);
  assert.equal(released(form, [notice, approval], { now: NOW + 10_001 }).code, 'notice_missing');
});

test('a host on which no channel was observed gets none, and so starts nothing', () => {
  const form = sealedOf();
  assert.deepEqual(Object.keys(channelsOf(TERMINAL)), ['repeated_progress', 'native_question']);
  assert.deepEqual(Object.keys(channelsOf({ client: null, surface: 'declared' })), ['declared_progress'], 'no program is a person');
  const others = [
    { client: 'claude-code', surface: 'vscode' }, { client: 'claude-code', surface: 'desktop' }, { client: 'xcode', surface: 'terminal' }, { client: 'codex', surface: 'terminal' }, { client: 'Claude-Code', surface: 'terminal' },
    { client: 'claude-code' }, { surface: 'terminal' }, { client: null, surface: 'unknown' }, { client: 'claude-code', surface: 'declared' }, { surface: 'declared' }, {}, { client: undefined, surface: undefined }, { client: 'constructor', surface: 'constructor' },
  ];
  for (const host of others) {
    assert.deepEqual(Object.keys(channelsOf(host)), [], JSON.stringify(host));
    const refused = released(form, [terminalNotice(form), noticeFor(form)], { channels: channelsOf(host) });
    assert.deepEqual([refused.code, refused.reason], ['notice_missing', 'No verified channel can show a notice on this host.'], JSON.stringify(host));
  }
  assert.throws(() => { channelsOf(TERMINAL).easy = REPEATED_PROGRESS; }, TypeError);
  assert.throws(() => { REPEATED_PROGRESS.leadMs = 0; }, TypeError);
});

test('another host that shows a notice natively needs no delay and no repetition', () => {
  const form = sealedOf({ rights: { write: ['src/'] } });
  // A stand-in for a host that a later step verifies: it shows the notice at once, and as long as the action waits.
  const native = { native_display: { level: 'host_receipt', wasGiven: () => true, isCurrent: () => true } };
  const notice = noticeFor(form, { channel: 'native_display', at: NOW });
  assert.equal(released(form, [notice, approvalOf(form, { at: NOW })], { channels: native }).ok, true);
  assert.equal(released(form, [notice, approvalOf(form, { at: NOW })]).ok, false, 'not on a host that was not verified for it');
  const plain = sealedOf();
  assert.equal(released(plain, [noticeFor(plain, { channel: 'native_display', at: NOW })], { channels: native }).ok, true);
});

test('the lifetime of an approval comes from the installation and cannot be set from outside', () => {
  const host = hostInstance({ dataRoot: '/p/data/agy-x', pluginRoot: '/src/agy', user: 501, limits: ALL_RIGHTS }).instance;
  const file = { version: 1, instance: 'build', caller: 'ci', dataRoot: '/srv/agy' };
  const named = parseInstance(JSON.stringify(file), true).instance;
  assert.deepEqual([host.policy.approvalMs, named.policy.approvalMs], [600_000, 600_000]);
  assert.deepEqual([host.showsNotices, named.showsNotices, parseInstance(JSON.stringify({ ...file, showsNotices: true }), false).instance.showsNotices], [false, false, true]);
  for (const fields of [{ approvalMs: 1 }, { channels: ['native_display'] }, { notice: 'none' }, { showsNotices: 'yes' }]) assert.equal(parseInstance(JSON.stringify({ ...file, ...fields }), true).code, 'instance_unbound', JSON.stringify(fields));
});

test('no module of the core knows a time, a number or a word of a channel, and only one decides on notices and approvals', () => {
  const LIB = join(PLUGIN_ROOT, 'scripts', 'lib');
  const codeOf = (name) => readFileSync(join(LIB, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  assert.doesNotMatch(codeOf('release-rule.mjs'), /\b\d{2,}\b|\d_\d/, 'a number');
  const core = ['canonical', 'refusal', 'rights', 'task-identity', 'request', 'authorize', 'submission', 'precondition', 'record-chain', 'release-rule', 'settlement', 'task-records', 'journal', 'prepared-form', 'space', 'space-rule', 'task-objects', 'record-trust', 'instance', 'grant', 'job-start', 'job-supervisor'];
  for (const name of core) assert.doesNotMatch(codeOf(`${name}.mjs`), /\bmessages\b|firstAt|lastAt|(?:lead|spread|fresh)Ms|NOTICE_[A-Z]|[Cc]laude|terminal|progress/, name);
  const modules = readdirSync(LIB).filter((name) => name.endsWith('.mjs'));
  // These read lines that the agent itself prints and that are called notices there; they have nothing to do with a start.
  const ofTheAgent = ['agent-run.mjs', 'agy-events.mjs'];
  const deciding = modules.filter((name) => !ofTheAgent.includes(name) &&/kind === '(?:notice|approval)'/.test(codeOf(name)));
  assert.deepEqual(deciding, ['release-rule.mjs']);
  const naming = modules.filter((name) => /REPEATED_PROGRESS|repeated_progress/.test(codeOf(name)));
  assert.deepEqual(naming, ['notice-channels.mjs']);
});
