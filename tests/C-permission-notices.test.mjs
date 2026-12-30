// SPDX-License-Identifier: Apache-2.0
/** @file Checks command-mode classification and permission notice triggers and text. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandTool, toolClass } from '../plugins/agy/scripts/lib/agy-tools.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { attributeRun } from '../plugins/agy/scripts/lib/preflight.mjs';
import { PERMISSION_NOTICE_IDS, renderNotice } from '../plugins/agy/scripts/lib/render-notice.mjs';
import { forAll, randomString } from './generators.mjs';

const VERSION = '1.5.32';
const COMMAND = commandTool(VERSION);
const MODES = [undefined, 'denied', 'sandboxed', 'unrecognized'];
const READ_ONLY_KINDS = ['review', 'task', 'gate'];

const step = (name, lastState, stepIndex) => ({
  name, lastState, stepIndex, toolClass: toolClass(VERSION, name), open: lastState === 'active', deniedKind: null,
});

const stopped = {
  promptSent: false, pluginStop: { reason: 'init_check' },
  confirmation: { ok: false, problems: [{ fact: 'init.permission_mode', found: 'request-review', expected: 'proceed-in-sandbox' }] },
};

const run = (steps, facts = {}) => ({
  agyVersion: VERSION, promptSent: true, resultStatus: 'success', finishedReason: null, denials: [],
  exit: { code: 0, signal: null, spawnError: null }, response: 'Done.', toolSteps: steps,
  otherToolErrors: steps.filter((one) => one.lastState === 'error' && !one.deniedKind)
    .map((one) => ({ stepIndex: one.stepIndex, tool: one.name })),
  ...facts,
});

const classify = (kind, facts, jobFacts = {}, profile = kind === 'task' ? 'task-read-only' : 'review-read-only') =>
  classifyJob({
    kind, runFacts: facts, request: { profile }, supervisionFacts: null,
    jobFacts: { census: { steps: facts?.toolSteps ?? [] }, ...jobFacts }, expectation: { schema: null },
  });

const permission = ({ notices }) => notices.filter(({ id }) => PERMISSION_NOTICE_IDS.includes(id));
const pick = (random, values) => values[Math.floor(random() * values.length)];

test('generated command and write steps respect read-only command mode, including cancel qualifications', () => {
  forAll(600, 30241, (random) => {
    const commandMode = pick(random, MODES);
    const steps = Array.from({ length: Math.floor(random() * 12) }, (_, index) =>
      step(pick(random, [COMMAND, 'write_file', 'read_file', 'read_url_content', 'browser_subagent', 'unknown']), pick(random, ['done', 'active', 'error']), index));
    const facts = run(steps);
    const violation = steps.some(({ name, lastState, open }) =>
      (lastState === 'done' || open) && (name === 'write_file' || (name === COMMAND && commandMode !== 'sandboxed')));
    for (const kind of ['review', 'task']) {
      assert.equal(classify(kind, facts, { commandMode }).outcome.failureClass === 'read_only_violation', violation);
    }
    const cancelled = classify('task', facts, { commandMode, cancelRequested: true }).outcome;
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(Boolean(cancelled.qualifications?.includes('read_only_violation')), violation);
  });
});

test('read-only tasks still fail closed when a sandboxed run has no census', () => {
  assert.equal(classify('task', run([]), { commandMode: 'sandboxed', census: null }).outcome.failureClass, 'read_only_violation');
});

for (const kind of ['review', 'task']) {
  test(`${kind} reports an ordinary sandboxed command error as a tool error`, () => {
    const { outcome, notices } = classify(kind, run([step(COMMAND, 'error', 1)]), { commandMode: 'sandboxed' });
    assert.notEqual(outcome.failureClass, 'soft_denied');
    assert.deepEqual(notices.filter(({ id }) => id === 'other_tool_error'),
      [{ id: 'other_tool_error', params: { tool: COMMAND, count: 1 } }]);
  });
  test(`${kind} treats a command denial as soft_denied in either mode`, () => {
    const denial = { source: 'step', kind: 'deny_rule', action: 'command', stepIndex: 1, text: '' };
    const facts = run([{ ...step(COMMAND, 'error', 1), deniedKind: denial.kind }], { denials: [denial] });
    for (const commandMode of ['sandboxed', 'denied']) {
      const { outcome, notices } = classify(kind, facts, { commandMode });
      assert.equal(outcome.failureClass, 'soft_denied');
      assert.ok(!notices.some(({ id }) => id === 'other_tool_error'));
    }
  });
}

test('a sandboxed read-only rescue emits no tool error notice for a file read error', () => {
  const { notices } = classify('task', run([step('read_file', 'error', 1)]), { commandMode: 'sandboxed' });
  assert.ok(!notices.some(({ id }) => id === 'other_tool_error'));
});

test('a review reports an unindexed sandboxed command error alongside a forbidden effect error', () => {
  const facts = run([step(COMMAND, 'error', null), step('write_file', 'error', null)]);
  const { outcome, notices } = classify('review', facts, { commandMode: 'sandboxed' });
  assert.equal(outcome.failureClass, 'soft_denied');
  assert.deepEqual(notices.filter(({ id }) => id === 'other_tool_error'),
    [{ id: 'other_tool_error', params: { tool: COMMAND, count: 1 } }]);
});

const denied = (commandModeReason, extra = {}) => ({ commandMode: 'denied', commandModeReason, ...extra });
const approvalRun = run([], { denials: [
  { source: 'notice', kind: 'approval_unavailable', action: 'command', text: '' },
  { source: 'step', kind: 'approval_unavailable', action: 'unsandboxed', text: '' },
] });
const approvalJob = { commandMode: 'sandboxed', reportedPermissionMode: 'proceed-in-sandbox' };
const stoppedJob = { reportedPermissionMode: 'request-review', expectedPermissionMode: 'proceed-in-sandbox' };
const savedRun = run([], { confirmation: { ok: true, savedPermission: 'always-proceed', problems: [] } });
const examples = [
  ['commands_off_platform', denied('platform'), null, {},
    "Commands stay off in this read-only job, because the plugin uses agy's sandbox for read-only jobs on macOS only."],
  ['commands_off_version', denied('version', { installation: { version: '1.5.31' } }), null, { version: '1.5.31' },
    'Commands stay off in this read-only job, because agy 1.5.31 is older than 1.5.32.'],
  ['commands_off_saved_mode', denied('saved_mode'), null, {},
    'Commands stay off in this read-only job, because your saved agy Tool Permission is not proceed-in-sandbox, and the plugin adds no permission of its own.'],
  ['commands_off_location', denied('location_temp'), null, { location: 'temp' },
    "Commands stay off in this read-only job, because the workspace lies in or contains a temporary folder that agy's sandbox lets commands write."],
  ['commands_off_location', denied('location_cache'), null, { location: 'cache' },
    "Commands stay off in this read-only job, because the workspace lies in or contains a build-cache folder that agy's sandbox lets commands write."],
  ['commands_off_location_unresolved', denied('location_unresolved'), null, {},
    "Commands stay off in this read-only job, because the plugin cannot resolve a temporary or build-cache folder that agy's sandbox lets commands write."],
  ['commands_off_rule', denied('read_url_rule'), null, {},
    'Commands stay off in this read-only job, because the plugin cannot show that your read_url deny or ask rules bind sandboxed commands.'],
  ['stopped_mode', stoppedJob, run([], stopped), { value: 'request-review', expected: 'proceed-in-sandbox' },
    'agy reported Tool Permission request-review instead of proceed-in-sandbox, so the job stopped before its prompt.'],
  ['stopped_binary', { binaryChanged: true }, null, {},
    'The agy binary changed after the plugin checked it, so the job stopped before its prompt.'],
  ['command_approval_unavailable', approvalJob, approvalRun, {},
    'agy asked for approval to run a command, which a read-only job cannot give.'],
  ['saved_permission_accepted', denied(null), savedRun, { value: 'always-proceed' },
    "agy used your saved Tool Permission always-proceed; the plugin denied commands and agy's write tools for this run."],
];

for (const [id, job, facts, params, sentence] of examples) {
  test(`${id} ${params.location ?? ''} triggers once per applicable job and renders the fixed sentence`, () => {
    const expected = [{ id, params }];
    for (const kind of READ_ONLY_KINDS) assert.deepEqual(permission(classify(kind, facts, job)), expected);
    assert.deepEqual(permission(classify('seed', facts, job)), []);
    assert.deepEqual(permission(classify('task', facts, job, 'task-write')), id.startsWith('stopped_') ? expected : []);
    for (const kind of READ_ONLY_KINDS) assert.equal(renderNotice(expected[0], kind), sentence);
  });
}

test('denied mode suppresses command approval notices even when init reports proceed-in-sandbox', () => {
  for (const kind of READ_ONLY_KINDS) {
    assert.deepEqual(permission(classify(kind, approvalRun, { ...approvalJob, commandMode: 'denied' })), [], kind);
  }
});

test('permission notices require the matching evidence', () => {
  assert.deepEqual(permission(classify('review', savedRun)), []);
  assert.deepEqual(permission(classify('task', { ...savedRun, confirmation: { ok: false, savedPermission: 'always-proceed' } }, denied(null))), []);
  assert.deepEqual(permission(classify('task', { ...approvalRun, denials: [{ kind: 'approval_unavailable', action: 'custom' }] }, approvalJob)), []);
  assert.deepEqual(permission(classify('task', approvalRun, { ...approvalJob, reportedPermissionMode: 'request-review' })), []);
  assert.deepEqual(permission(classify('task', run([], { ...stopped, promptSent: true }), stoppedJob)), []);
  assert.deepEqual(permission(classify('task', run([]), { binaryChanged: true })), []);
});

for (const [kind, profile] of [['review', 'review-read-only'], ['task', 'task-read-only']]) {
  test(`${profile} with a changed binary and an accepted saved mode ends profile_unconfirmed`, () => {
    for (const savedPermission of ['always-proceed', 'proceed-in-sandbox']) {
      const facts = run([], {
        ...stopped,
        init: { permissionMode: savedPermission },
        confirmation: { ok: false, savedPermission, problems: [{ fact: 'identity' }] },
      });
      const commandMode = 'denied';
      const preflight = { commandMode, record: { settings: { toolPermission: savedPermission } } };
      const attribution = attributeRun(facts, preflight, { profile });
      const result = classify(kind, facts, { ...attribution, commandMode, binaryChanged: true }, profile);
      assert.deepEqual([result.slot, result.outcome.state, result.outcome.failureClass],
        ['3:profile_unconfirmed', 'failed', 'profile_unconfirmed'], savedPermission);
      assert.deepEqual(permission(result), [{ id: 'stopped_binary', params: {} }], savedPermission);
    }
  });
}

test('generated hostile permission parameters render only fixed text and allowed substitutions', () => {
  const safe = {
    expected: ['strict', 'proceed-in-sandbox'], value: ['request-review', 'always-proceed'],
    version: ['1.5.32', '1.5.32-rc.2'], location: ['temp', 'cache'],
  };
  const fallback = { expected: 'other', value: 'other', version: 'unknown', location: 'temporary or build-cache' };
  const locationNames = { temp: 'temporary', cache: 'build-cache' };
  forAll(500, 72191, (random) => {
    const hostile = () => {
      const raw = `<unsafe:${randomString(random, 'abc<>123\n\u0000', 30)}>`;
      return pick(random, [raw, `1.5.32\n${raw}`, `1.5.32-${'x'.repeat(30)}`, { raw }, [raw], 123, null, undefined]);
    };
    const pairs = Object.entries(safe).map(([key, valid]) => {
      const value = random() < 0.25 ? pick(random, valid) : hostile();
      const expected = valid.includes(value) ? (key === 'location' ? locationNames[value] : value) : fallback[key];
      return [key, value, expected];
    });
    const params = Object.fromEntries(pairs.map(([key, value]) => [key, value]));
    const expected = Object.fromEntries(pairs.map(([key, , rendered]) => [key, rendered]));
    for (const [id, , , , sentence] of examples) {
      const template = {
        commands_off_version: sentence.replace('1.5.31', expected.version),
        commands_off_location: sentence.replace(/(?:temporary|build-cache) folder/, `${expected.location} folder`),
        stopped_mode: sentence.replace('request-review', expected.value).replace(' instead of proceed-in-sandbox', params.expected === null ? '' : ` instead of ${expected.expected}`),
        saved_permission_accepted: sentence.replace('always-proceed', expected.value),
      };
      assert.equal(renderNotice({ id, params }, pick(random, READ_ONLY_KINDS)), template[id] ?? sentence);
    }
  });
});
