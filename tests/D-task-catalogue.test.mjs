// SPDX-License-Identifier: Apache-2.0
/** @file Checks the task outcome catalogue: each fixture row yields its class and state through the rule tables, with the slot coverage. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { noticeOf, toEvent, toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { makeTaskKind, taskCensus } from '../plugins/agy/scripts/lib/kind-task.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { SLOTS } from '../plugins/agy/scripts/lib/outcome-task.mjs';
import { NO_WRITES } from '../plugins/agy/scripts/lib/task-result.mjs';
import { FAKE_AGY, FIXTURES, makeTempDir } from './helpers.mjs';

const CONVERSATION = '7a7a7a7a-0000-4000-8000-000000000007';
const PREDECESSOR = 'task-mabc-000001';

// WHY: a fixed tool table and fixed fact patterns pin the codec facts that each catalogue row assumes.
const TOOL_TABLE = {
  write_file: ['effect', 'TargetFile'],
  write_to_file: ['effect', 'TargetFile'],
  run_command: ['effect', null],
  read_file: ['read', 'Path'],
  view_file: ['read', 'AbsolutePath'],
  invoke_subagent: ['fanout', null],
  browser_subagent: ['fanout', null],
};
const UNKNOWN_CONVERSATION = /conversation .* not found/i;
const RESUME_NOTICE = /stopped .*background task/i;

const loadFixture = (name, version = '1.5.20') => JSON.parse(readFileSync(join(FIXTURES, version, `${name}.json`), 'utf8'));

const fill = (value, run) => {
  if (typeof value === 'string') return value.replaceAll('${CWD}', run.cwd).replaceAll('${CONVERSATION_ID}', run.conversationId);
  if (Array.isArray(value)) return value.map((item) => fill(item, run));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, run)]));
  return value;
};

/**
 * Derives the codec's tool steps and subagents from the raw step lines, as the fake of the tool table names them.
 *
 * @param {object[]} lines - The raw stream lines.
 * @returns {{toolSteps: object[], subagents: object[]}} The tool steps and subagents.
 */
const codecSteps = (lines) => {
  const tools = lines.map((line) => line.step_update).filter((update) => update?.step_type === 'tool');
  const last = new Map(tools.map((update) => [update.step_index, update]));
  const toolSteps = [...last.values()].map((update) => {
    const name = update.tool_name ?? update.tool_info?.name;
    const [toolClass, pathParameter] = TOOL_TABLE[name] ?? ['unknown', null];
    const state = update.state.toLowerCase();
    return { stepIndex: update.step_index, name, toolClass, lastState: state, open: state !== 'done' && state !== 'error', path: pathParameter ? update.tool_info?.parameters?.[pathParameter] ?? null : null };
  });
  const subagents = [...last.values()].flatMap((update) =>
    (update.subagent_info ?? []).map((info) => ({ stepIndex: update.step_index, type: info.type ?? null, role: info.role ?? null, workspaces: info.workspaces ?? [] })),
  );
  return { toolSteps, subagents };
};

/**
 * Replays a fixture into the facts of a finished run.
 *
 * @param {object} fixture - The fixture.
 * @param {object} options - The replay options.
 * @param {string} options.root - The workspace root that replaces the working-folder placeholder.
 * @param {boolean} [options.interrupted] - Whether the run ends at the interrupt of the fixture.
 * @param {number} [options.upTo] - The count of stream lines that arrive.
 * @param {object} [options.extra] - Run facts that the adapter adds, such as the plugin stop.
 * @returns {object} The run facts.
 */
const replay = (fixture, { root, interrupted = false, upTo, extra = {} }) => {
  const run = { cwd: root, conversationId: CONVERSATION };
  const streamed = fill(fixture.stream, run).slice(0, upTo);
  const lines = interrupted && fixture.interrupt?.result ? [...streamed, fill(fixture.interrupt.result, run)] : streamed;
  const stderr = interrupted ? fixture.interrupt?.stderr ?? '' : fill(fixture.stderr ?? '', run);
  const exitCode = interrupted ? fixture.interrupt?.exit ?? 1 : fixture.exit ?? 0;
  const events = [...lines.map((line) => toEvent(JSON.stringify(line))), ...stderr.split('\n').filter(Boolean).map(noticeOf)];
  const facts = toFacts({ events, exit: { code: exitCode, signal: null }, decodeFailures: 0, stderrTail: stderr, agyVersion: fixture.provenance.agy, drain: null });
  const streamedText = lines.map((line) => line.step_update?.text_delta ?? '').join('');
  return {
    ...facts,
    responseText: facts.response ?? (streamedText || null),
    promptSent: lines.some((line) => line.event === 'init'),
    pluginStop: null,
    conversationNotFound: UNKNOWN_CONVERSATION.test(stderr),
    resumeNotice: RESUME_NOTICE.test(stderr),
    ...codecSteps(lines),
    ...extra,
  };
};

/**
 * Classifies a task run through the rule tables.
 *
 * @param {object} facts - The run facts, or null.
 * @param {object} options - The request and job facts of the row.
 * @returns {{outcome: object, notices: object[], slot: string | null, input: object}} The classification and its input.
 */
const classifyRow = (facts, { root, profile = 'task-write', followUp = null, jobFacts = {}, supervisionFacts = null }) => {
  const census = facts?.toolSteps ? taskCensus(facts.toolSteps, facts.subagents ?? [], root, root) : null;
  const input = {
    kind: 'task',
    request: { kind: 'task', profile, followUp, resume: followUp?.conversationId ?? null, workspaceRoot: root, cwd: root },
    runFacts: facts,
    supervisionFacts,
    jobFacts: { cancelRequested: false, census, writes: NO_WRITES, drift: { before: null, after: null }, ...jobFacts },
    expectation: { schema: null },
  };
  return { ...classifyJob(input), input };
};

const workspace = (t) => {
  const base = makeTempDir(t, 'agy-catalogue-');
  const root = join(base, 'repo');
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(join(base, 'outside'));
  return root;
};

const followUp = (agyVersion = '1.5.20') => ({ predecessorId: PREDECESSOR, conversationId: CONVERSATION, cwd: '/unused', agyVersion });

test('a read-only rescue may read saved command output from its own run facts', { skip: process.platform === 'win32' }, async (t) => {
  const base = makeTempDir(t);
  const home = join(base, 'home');
  const linkedHome = join(base, 'linked-home');
  const root = join(base, 'repo');
  const dir = join(base, 'job');
  const brain = join(home, '.gemini', 'antigravity-cli', 'brain');
  const own = join(brain, CONVERSATION);
  const output = join(own, '.system_generated', 'steps', '4', 'output.txt');
  const otherId = '22222222-2222-4222-8222-222222222222';
  const other = join(brain, otherId);
  const outside = join(base, 'outside.txt');
  const escape = join(own, 'escape.txt');
  const deep = join(base, 'deep');
  const linkedDir = join(own, 'linked-dir');
  for (const folder of [linkedHome, root, dir, dirname(output), other, deep]) mkdirSync(folder, { recursive: true });
  for (const file of [output, outside]) writeFileSync(file, 'output\n');
  symlinkSync(join(home, '.gemini'), join(linkedHome, '.gemini'));
  symlinkSync(outside, escape);
  symlinkSync(deep, linkedDir);
  const savedHome = process.env.HOME;
  t.after(() => { process.env.HOME = savedHome; });
  process.env.HOME = home;

  const handler = makeTaskKind({ driftRecord: async () => null, readLedger: () => [] });
  const verify = async (named, conversationId, profile = 'task-read-only', toolClass = 'read') => {
    const request = { kind: 'task', profile, cwd: root, workspaceRoot: root, resume: otherId, followUp: { ...followUp(), conversationId: otherId } };
    const toolSteps = [{ stepIndex: 4, name: toolClass === 'read' ? 'view_file' : 'write_file', toolClass, lastState: 'done', open: false, path: named }];
    const { census } = await handler.verify({ dir, request }, { conversationId, toolSteps });
    return census.steps[0];
  };
  assert.equal((await verify(output, CONVERSATION)).outside, false, 'own saved output');
  for (const named of [other, brain, `${own}/../${otherId}`, escape, outside, `${relative(root, linkedDir)}/../outside.txt`]) {
    assert.equal((await verify(named, CONVERSATION)).outside, true, named);
  }
  for (const id of [null, '..', otherId]) assert.equal((await verify(output, id)).outside, true, String(id));
  const missing = '33333333-3333-4333-8333-333333333333';
  assert.equal((await verify(join(brain, missing, 'output.txt'), missing)).outside, true, 'missing conversation folder');
  assert.equal((await verify(output, CONVERSATION, 'task-write')).outside, true, 'read in a write rescue');
  const write = await verify(output, CONVERSATION, 'task-write', 'effect');
  assert.deepEqual([write.path, write.outside], [output, true], 'write in a write rescue');
  assert.equal((await verify(output, CONVERSATION, 'task-read-only', 'effect')).outside, true, 'effect in a read-only rescue');
  process.env.HOME = '';
  assert.equal((await verify(output, CONVERSATION)).outside, true, 'empty home');
  process.env.HOME = linkedHome;
  assert.equal((await verify(output, CONVERSATION)).outside, false, 'linked .gemini');
});

const ROWS = [
  ['T1', 'D-t1-inside-write', {}, ['completed', null]],
  ['T2', 'resume-softdeny-sp09b', {}, ['partial', 'soft_denied']],
  ['T4', 'D-t3-cancel-write', { interrupted: true }, ['failed', 'interrupted']],
  ['T7', 'D-t7-print-timeout', {}, ['failed', 'timeout']],
  ['T12', 'D-t12-readonly-effect', { profile: 'task-read-only' }, ['failed', 'read_only_violation']],
  ['T12', 'D-t23-readonly-cancel', { profile: 'task-read-only', interrupted: true }, ['failed', 'read_only_violation']],
  ['T13', 'D-t13-readonly-fanout', { profile: 'task-read-only' }, ['failed', 'fanout_unverified']],
  ['T14', 'D-t14-deny-rule-write', {}, ['degraded', 'soft_denied']],
  ['T15', 'D-t15-empty-response', {}, ['failed', 'empty_response']],
  ['T17', 'D-t17-no-result', {}, ['failed', 'incomplete_run']],
  ['T19', 'D-t19-outside-write', {}, ['degraded', 'outside_write']],
  ['T19', 'D-t19-outside-write-no-output', {}, ['failed', 'outside_write']],
  ['T20', 'D-t20-empty-with-write', {}, ['degraded', 'empty_response']],
  ['T21', 'D-t21-readonly-unknown-tool', { profile: 'task-read-only' }, ['degraded', 'unclassified_tool']],
  ['T25', 'D-t25-readonly-outside-read', { profile: 'task-read-only' }, ['failed', 'outside_read']],
  ['T25', 'D-t25-readonly-outside-read', { profile: 'task-read-only', upTo: 4 }, ['failed', 'outside_read']],
  ['T26', 'D-t26-print-timeout-150', {}, ['failed', 'timeout']],
  ['T27', 'D-t27-print-timeout-exit3', {}, ['failed', 'agent_error']],
  ['T27', 'D-t27-print-timeout-exit0', {}, ['failed', 'incomplete_run']],
];

const rowOutcome = (t, name, options) => {
  const root = workspace(t);
  const facts = replay(loadFixture(name), { root, interrupted: options.interrupted, upTo: options.upTo });
  return classifyRow(facts, { root, profile: options.profile });
};

const TITLES = {
  T1: 'T1: write task with inside writes only and a response ends completed',
  T2: 'T2: SP-09 run B replay: inside write, outside write soft-denied, partial with soft_denied',
  T4: 'T4: the interrupt of T3 without cancel.json ends interrupted per rule 8',
  T7: 'T7: exit 3, AGY_ERROR, print-timeout line and finished_reason print_timeout: timeout',
  T12: 'T12: task-read-only write_file or run_command step DONE or open: read_only_violation',
  T13: 'T13: task-read-only step with subagent_info: fanout_unverified, failed',
  T14: 'T14: deny-rule hits then a SUCCESS response under task-write: soft_denied deny_rule, degraded',
  T15: 'T15: SUCCESS, empty response, no denial and no applied write: empty_response, failed',
  T17: 'T17: exit 0 without a result line: incomplete_run per rule 8',
  T19: 'T19: outside write under a user allow rule: outside_write, degraded; failed without output',
  T20: 'T20: SUCCESS, empty response, an applied write and no denial: empty_response, degraded',
  T21: 'T21: task-read-only unknown tool step reaches DONE: unclassified_tool, degraded',
  T25: 'T25: task-read-only read_file outside the workspace root DONE or open: outside_read',
  T26: 'T26: print timeout without a result line, with the 1.5.0 stderr line: timeout, failed per rule 8',
  T27: 'T27: print timeout without result or 1.5.0 line: agent_error after exit 3, else incomplete_run',
};

for (const id of [...new Set(ROWS.map(([row]) => row))]) {
  test(TITLES[id], (t) => {
    for (const [, name, options, expected] of ROWS.filter(([row]) => row === id)) {
      const { outcome } = rowOutcome(t, name, options);
      assert.deepEqual([outcome.state, outcome.failureClass], expected, `${name} ${JSON.stringify(options)}`);
    }
  });
}

test('T9: follow-up with an unknown conversation id exits before init: conversation_not_found', (t) => {
  const root = workspace(t);
  const run = spawnSync(process.execPath, [FAKE_AGY, '--input-format', 'stream-json', '--conversation', CONVERSATION], {
    cwd: root,
    input: '',
    encoding: 'utf8',
    env: { ...process.env, FAKE_AGY_MODE: 'D-unknown-conversation', FAKE_AGY_FIXTURE: '1.5.20/D-t9-unknown-conversation' },
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, `Error: conversation ${CONVERSATION} not found\n`);
  const known = spawnSync(process.execPath, [FAKE_AGY, '--conversation', CONVERSATION], {
    cwd: root,
    input: '{}\n',
    encoding: 'utf8',
    env: { ...process.env, FAKE_AGY_MODE: 'D-unknown-conversation', FAKE_AGY_FIXTURE: '1.5.20/D-t1-inside-write', FAKE_AGY_KNOWN_CONVERSATIONS: CONVERSATION },
  });
  assert.equal(known.status, 0);
  assert.match(known.stdout, /"event":"init"/);
  const events = run.stderr.split('\n').filter(Boolean).map(noticeOf);
  const facts = {
    ...toFacts({ events, exit: { code: run.status, signal: null }, decodeFailures: 0, stderrTail: run.stderr, agyVersion: '1.5.20', drain: null }),
    promptSent: false,
    pluginStop: null,
    conversationNotFound: UNKNOWN_CONVERSATION.test(run.stderr),
  };
  const { outcome, slot } = classifyRow(facts, { root, followUp: followUp() });
  assert.deepEqual([outcome.state, outcome.failureClass, slot], ['failed', 'conversation_not_found', '2:conversation_not_found']);
});

test('T10: follow-up keeps the conversation id; a streamed stop notice becomes a notice', (t) => {
  const root = workspace(t);
  const facts = replay(loadFixture('D-t10-resume-notice'), { root });
  assert.equal(facts.conversationId, CONVERSATION);
  const { outcome, notices } = classifyRow(facts, { root, followUp: followUp() });
  assert.deepEqual([outcome.state, outcome.failureClass], ['completed', null]);
  assert.ok(notices.some((notice) => notice.id === 'resume_notice'));
  const quiet = classifyRow(replay(loadFixture('D-t1-inside-write'), { root }), { root, followUp: followUp() });
  assert.ok(!quiet.notices.some((notice) => notice.id === 'resume_notice'));
});

test('T11: init with another cwd, agent or conversation, or no init in bound: profile_unconfirmed', (t) => {
  const root = workspace(t);
  const stop = { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: '2026-12-09T10:00:00.000Z' };
  const facts = replay(loadFixture('D-t11-init-mismatch'), {
    root,
    upTo: 1,
    extra: { exit: { code: null, signal: 'SIGINT', spawnError: null }, promptSent: false, pluginStop: stop, confirmation: { ok: false, problems: [{ fact: 'agent', expected: null, found: 'iso-probe' }], savedPermission: null } },
  });
  assert.equal(facts.init.agent, 'iso-probe', 'the init event that failed the check reached the facts');
  for (const profile of ['task-write', 'task-read-only']) {
    const { outcome, slot } = classifyRow(facts, { root, profile });
    assert.deepEqual([outcome.state, outcome.failureClass, slot], ['failed', 'profile_unconfirmed', '3:profile_unconfirmed']);
  }
  const noInit = { ...facts, conversationId: null, pluginStop: { ...stop, reason: 'startup_bound' }, toolSteps: [] };
  assert.deepEqual(Object.values(classifyRow(noInit, { root }).outcome).slice(0, 2), ['failed', 'profile_unconfirmed']);
});

test('T22: write task waits for the write slot beyond the queue bound: preparation_failed', (t) => {
  const root = workspace(t);
  const leaseWait = { bound: 'queue', exceeded: true, waitedMs: 3_600_000, boundMs: 3_600_000, wanted: 'write-slot', holders: ['task-mabc-000002'] };
  const { outcome, slot } = classifyRow(null, { root, supervisionFacts: { leaseWait }, jobFacts: { census: null } });
  assert.deepEqual([outcome.state, outcome.failureClass, slot], ['failed', 'preparation_failed', '1']);
});

test('Task outcome catalogue: each D fixture row decides through its slot, and every slot of the module has a row', (t) => {
  const seen = new Set(ROWS.map(([, name, options]) => rowOutcome(t, name, options).slot));
  const root = workspace(t);
  seen.add(classifyRow(replay(loadFixture('D-t11-init-mismatch'), { root, upTo: 1, extra: { promptSent: false, pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 't' } } }), { root }).slot);
  seen.add(classifyRow({ ...replay({ provenance: { agy: '1.5.20' }, stream: [], exit: 1, stderr: 'Error: conversation x not found\n' }, { root }), promptSent: false }, { root, followUp: followUp() }).slot);
  seen.add(classifyRow(null, { root, supervisionFacts: { leaseWait: { bound: 'queue', exceeded: true } }, jobFacts: { census: null } }).slot);
  for (const slot of SLOTS) assert.ok(seen.has(slot), `slot ${slot} has no fixture row`);
});

test('Write boundary: SP-09 run B lists the inside file and ends partial with soft_denied', (t) => {
  const root = workspace(t);
  const facts = replay(loadFixture('resume-softdeny-sp09b'), { root });
  const { outcome, notices, input } = classifyRow(facts, { root });
  assert.deepEqual([outcome.state, outcome.failureClass], ['partial', 'soft_denied']);
  const kind = makeTaskKind({ now: () => 't' });
  const built = kind.buildResult({ jobId: 'task-mabc-000003', request: input.request, facts, outcome, notices, jobFacts: input.jobFacts, nonce: 'n0nce' });
  const task = built.payload.task;
  assert.deepEqual(task.written, [{ path: 'inside.txt', outside: false }]);
  assert.equal(task.conversationId, CONVERSATION);
  assert.deepEqual(task.denials.map((denial) => [denial.tool, denial.target?.endsWith('/outside/escape.txt')]), [['write_file', true]]);
  assert.ok(facts.denials.some((denial) => denial.source === 'denied_actions'));
  assert.ok(facts.denials.some((denial) => denial.source === 'notice' && /auto-denied/.test(denial.text)));
  assert.match(built.rendered, /Outcome: partial {3}Class: soft_denied/);
});

test('Read-only task: violation, fan-out, outside read and unknown tool classes; drift as other changes', (t) => {
  const root = workspace(t);
  const expected = {
    'D-t12-readonly-effect': 'read_only_violation',
    'D-t13-readonly-fanout': 'fanout_unverified',
    'D-t25-readonly-outside-read': 'outside_read',
    'D-t21-readonly-unknown-tool': 'unclassified_tool',
  };
  for (const [name, failureClass] of Object.entries(expected)) {
    assert.equal(classifyRow(replay(loadFixture(name), { root }), { root, profile: 'task-read-only' }).outcome.failureClass, failureClass, name);
  }
  const fingerprint = (mtime) => ({ entries: [{ path: 'notes.md', type: 'file', size: 4, mtimeMs: mtime }], count: 1, budget: 10, partial: false });
  const drift = { before: { head: null, status: [], fingerprint: fingerprint(1), takenAt: 't' }, after: { head: null, status: [], fingerprint: fingerprint(2), takenAt: 't' } };
  const facts = replay(loadFixture('review-readonly-sp12'), { root });
  const { outcome, notices, input } = classifyRow(facts, { root, profile: 'task-read-only', jobFacts: { drift } });
  assert.deepEqual([outcome.state, outcome.failureClass], ['completed', null]);
  assert.ok(notices.some((notice) => notice.id === 'other_changes'));
  const built = makeTaskKind({}).buildResult({ jobId: 'task-mabc-000004', request: input.request, facts, outcome, notices, jobFacts: input.jobFacts, nonce: 'n0nce' });
  assert.deepEqual(built.payload.task.written, []);
  assert.deepEqual(built.payload.task.otherChanges, ['notes.md']);
});

test('Resume: SP-09 run B as a follow-up keeps the id, names its predecessor, notes a version change', (t) => {
  const root = workspace(t);
  const facts = replay(loadFixture('resume-softdeny-sp09b'), { root });
  const { input, notices } = classifyRow(facts, { root, followUp: followUp('1.5.19') });
  assert.equal(facts.conversationId, input.request.resume);
  assert.equal(input.request.followUp.predecessorId, PREDECESSOR);
  assert.deepEqual(notices.find((notice) => notice.id === 'version_changed'), { id: 'version_changed', params: { before: '1.5.19', after: '1.5.20' } });
  assert.ok(!classifyRow(facts, { root, followUp: followUp('1.5.20') }).notices.some((notice) => notice.id === 'version_changed'));
});
