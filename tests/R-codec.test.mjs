// SPDX-License-Identifier: Apache-2.0
/** @file Checks the print-mode codec: the tolerant reader, the recorded fixtures, the reduction to RunFacts and the merging of denials. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeTurn, mergeDenials, noticeOf, toEvent, toFacts, toLogFacts, toPermissionFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { tableFor } from '../plugins/agy/scripts/lib/agy-tools.mjs';
import { FIXTURES } from './helpers.mjs';
import { forAll, randomString } from './generators.mjs';

const RUN = { cwd: '/repo', conversationId: '11111111-2222-4333-8444-555555555555', schema: { type: 'object' } };

const fill = (value) => {
  if (value === '${JSON_SCHEMA}') return RUN.schema;
  if (typeof value === 'string') return value.replaceAll('${CWD}', RUN.cwd).replaceAll('${CONVERSATION_ID}', RUN.conversationId);
  if (Array.isArray(value)) return value.map(fill);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
  return value;
};

const fixtureLines = (name) =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')).stream.map((line) => JSON.stringify(fill(line)));

const factsOf = (events, overrides = {}) =>
  toFacts({ events, exit: { code: 0, signal: null }, decodeFailures: 0, stderrTail: '', agyVersion: '1.5.20', drain: null, ...overrides });

const resultEvent = (denied_actions) => toEvent(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', denied_actions } }));

const deniedStep = (tool, message) => toEvent(JSON.stringify({ event: 'step_update', step_update: {
  state: 'ERROR', step_type: 'tool', tool_name: tool, tool_info: { error: { type: 'TOOL_ERROR', message } },
} }));

test('the SP-07 stream decodes into 8 events with a finish step and the structured output', () => {
  const events = fixtureLines('1.5.20/review-schema-sp07').map(toEvent);
  assert.equal(events.length, 8);
  assert.ok(events.every(Boolean));
  assert.deepEqual(events.map((event) => event.kind), ['init', 'step', 'step', 'step', 'step', 'step', 'step', 'result']);
  assert.equal(events[6].stepType, 'finish');
  assert.equal(events[0].conversationId, RUN.conversationId);
  assert.equal(events[0].schemaAccepted, true);
  const facts = factsOf(events);
  assert.equal(facts.resultStatus, 'success');
  assert.equal(facts.finishedReason, null);
  assert.equal(facts.structuredOutput.verdict, 'needs-attention');
  assert.deepEqual(facts.denials, []);
  assert.equal(facts.schemaEchoed, true);
});

test('the SP-05 stream yields six denied error steps and a SUCCESS result without denied_actions', () => {
  const events = fixtureLines('1.5.20/review-denied-sp05').map(toEvent);
  assert.ok(events.every((event) => event && event.kind !== 'unknown'));
  const denied = events.filter((event) => event.kind === 'step' && event.denied);
  assert.equal(denied.length, 6);
  assert.ok(denied.every((event) => event.state === 'error' && event.rawState === 'ERROR' && event.deniedKind === 'deny_rule'));
  const facts = factsOf(events);
  assert.equal(facts.resultStatus, 'success');
  assert.equal(facts.finishedReason, null);
  assert.equal(facts.denials.length, 6);
});

test('the SP-09 soft deny yields approval_unavailable denials from the step, the notice and denied_actions', () => {
  const lines = fixtureLines('1.5.20/resume-softdeny-sp09b');
  const stderr = 'jetski: no output produced, a tool required the write_file permission that headless mode cannot prompt for, so it was auto-denied';
  const events = [...lines.map(toEvent), noticeOf(stderr)];
  const facts = factsOf(events);
  assert.deepEqual(
    facts.denials.map((denial) => [denial.source, denial.kind]),
    [['step', 'approval_unavailable'], ['notice', 'approval_unavailable'], ['denied_actions', 'approval_unavailable']],
  );
});

test('the tolerant reader keeps unknown events, unknown step types and unknown states', () => {
  const unknownEvent = toEvent(JSON.stringify({ event: 'heartbeat', at: 1 }));
  assert.deepEqual(unknownEvent, { kind: 'unknown', raw: { event: 'heartbeat', at: 1 } });
  const step = toEvent(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'PAUSED', step_type: 'planner', extra: true } }));
  assert.deepEqual([step.kind, step.state, step.rawState, step.stepType, step.rawStepType], ['step', 'other', 'PAUSED', 'other', 'planner']);
  const result = toEvent(JSON.stringify({ event: 'result', result: { status: 'MAYBE', novel: 1 } }));
  assert.deepEqual([result.status, result.rawStatus], ['other', 'MAYBE']);
  assert.equal(toEvent(JSON.stringify(42)).kind, 'unknown');
});

test('a truncated last line and a garbage line are decode failures, never exceptions', () => {
  const lines = fixtureLines('1.5.20/review-schema-sp07');
  const truncated = lines.at(-1).slice(0, 40);
  assert.equal(toEvent(truncated), undefined);
  assert.equal(toEvent('not json'), undefined);
  const events = [...lines.slice(0, -1), truncated].map(toEvent).filter(Boolean);
  const facts = factsOf(events, { decodeFailures: 1 });
  assert.equal(facts.resultStatus, null);
  assert.equal(facts.decodeFailures, 1);
});

test('toEvent never throws and returns an event or undefined for any text', () => {
  forAll(2000, 7, (random) => {
    const line = randomString(random, '{}[]":,event step_update result init 0123 \\nAZ', 60);
    const event = toEvent(line);
    assert.ok(event === undefined || typeof event.kind === 'string');
  });
});

test('stderr notices carry their class, and the AGY_ERROR line becomes a fact', () => {
  assert.equal(noticeOf('AGY_ERROR {"status":"RESOURCE_EXHAUSTED"}').class, 'agy_error');
  assert.equal(noticeOf('error: interrupted').class, 'error_marker');
  assert.equal(noticeOf('authentication required').class, 'auth_required');
  assert.equal(noticeOf('anything else').class, 'other');
  const facts = factsOf([noticeOf('AGY_ERROR {"status":"RESOURCE_EXHAUSTED"}')]);
  assert.match(facts.agyError, /RESOURCE_EXHAUSTED/);
});

test('the recorded list of rules is read with every rule of every scope', () => {
  const { envelope } = JSON.parse(readFileSync(join(FIXTURES, '1.5.25', 'permissions-sp06b.json'), 'utf8'));
  const denied = ['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)'].map((rule) => ({ scope: 'global', kind: 'deny', rule }));
  assert.deepEqual(toPermissionFacts(`a line of text\n${JSON.stringify(envelope)}\n`), { readable: true, rules: denied, status: 'SUCCESS', numTurns: 0, conversationId: '' });
  const [project] = envelope.command.data.permissions;
  Object.assign(project, { allow: ['command(git)'], ask: ['mcp(*)'] });
  assert.deepEqual(toPermissionFacts(JSON.stringify(envelope)).rules.slice(0, 2), [{ scope: 'project', kind: 'ask', rule: 'mcp(*)' }, { scope: 'project', kind: 'allow', rule: 'command(git)' }]);
});

test('any answer that is no list of rules reads as unreadable, never as a list without rules', () => {
  const listing = (permissions) => JSON.stringify({ command: { data: { permissions } } });
  for (const text of ['', 'not json', '{"status":"SUCCESS"}', listing('all'), '[1,2]', listing([{ scope: 'global', allow: 'all' }]), listing([{ scope: 'global', deny: [1] }]), listing([{ allow: [] }]), listing([{ scope: 'global' }, { scope: 'global' }])]) {
    assert.equal(toPermissionFacts(text).readable, false, text);
  }
  forAll(500, 13, (random) => {
    const facts = toPermissionFacts(randomString(random, '{}[]":,command data permissions scope global deny', 80));
    assert.equal(typeof facts.readable, 'boolean');
  });
});

test('the log codec keeps counts and flags only, so no unmasked log line enters the facts', () => {
  const facts = toLogFacts('2026 effective settings: {"user":"someone"}\nworkspace /repo\nloaded 3 hooks.json files\nsilent sign-in started\nsigned in\n', '1.5.20');
  assert.equal(facts.hooksFiles, 3);
  assert.deepEqual(facts.signIn, { started: true, succeeded: true });
  assert.equal(facts.effectiveSettings, null);
  assert.equal(facts.workspace, null);
  assert.deepEqual(facts.lines, []);
  assert.equal(facts.effectiveSettingsSeen, true);
  assert.equal(toLogFacts('', '1.5.20').hooksFiles, null);
});

test('toFacts adds the init facts, the response text, the census and the result error', () => {
  const lines = fixtureLines('1.5.20/review-schema-sp07');
  const facts = factsOf(lines.map(toEvent));
  assert.deepEqual(facts.init, { cwd: '/repo', permissionMode: 'request-review', model: null, agent: null, toolCount: 60, schemaAccepted: true });
  assert.equal(facts.numTurns, 1);
  assert.match(facts.responseText, /"verdict"/);
  assert.deepEqual(facts.census, [{ name: 'read_file', toolClass: 'read', count: 1, done: 1, open: 0, errors: 0 }]);
  assert.deepEqual(facts.toolSteps.map((step) => [step.name, step.path, step.open]), [['read_file', '/repo/src/calc.js', false]]);
  const streamed = factsOf(lines.slice(0, -1).map(toEvent));
  assert.match(streamed.responseText, /"verdict"/, 'without a result line the response text is the streamed text');
  const startup = factsOf([toEvent(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'agent "x" not found', num_turns: 0 } }))]);
  assert.equal(startup.resultError, 'agent "x" not found');
});

test('the turn travels as one stream-json user event', () => {
  const line = encodeTurn('Review "this"\nplease');
  assert.ok(line.endsWith('\n'));
  assert.equal(line.trimEnd().split('\n').length, 1);
  assert.deepEqual(JSON.parse(line), { event: 'user', message: { content: 'Review "this"\nplease' } });
});

test('a command with file parameters never supplies a workspace write path', () => {
  for (const agyVersion of ['1.5.25', '1.5.32']) {
    const { table } = tableFor(agyVersion);
    const events = [table.command, 'write_file'].map((name, index) => toEvent(JSON.stringify({
      event: 'step_update', step_update: {
        state: 'DONE', step_index: index, step_type: 'tool', tool_name: name,
        tool_info: { name, parameters: { Path: 'output.txt' } },
      },
    })));
    assert.deepEqual(factsOf(events, { agyVersion }).toolSteps.map(({ path }) => path), [null, 'output.txt']);
  }
});

test('a command denial takes its kind from the permission reason', () => {
  const approval = 'printf %s "deny rule"';
  const denied = 'printf %s "user denied permission"';
  const events = [
    deniedStep('run_command', `permission check failed for unsandboxed ${JSON.stringify(approval)}: user denied permission to run command:\n${approval}\nDo not attempt to circumvent this denial.`),
    deniedStep('run_command', `permission check failed for command ${JSON.stringify(denied)}: Permission denied for command(${denied}). Matches user-configured deny rule.`),
  ];
  assert.deepEqual(factsOf(events).denials.map(({ kind }) => kind), ['approval_unavailable', 'deny_rule']);
});

test('an error of a step is understood as agy wrote it and kept with its secrets masked', () => {
  const secret = 'hunter2hunter2';
  const target = `curl -d "password=${secret}" x`;
  const plain = 'curl x';
  const [hidden, open] = [target, plain].map((command) => factsOf([deniedStep('run_command', `permission check failed for command ${JSON.stringify(command)}: Permission denied for unsandboxed(curl). Matches user-configured deny rule.`)]));
  const about = ({ denials: [{ action, kind }] }) => [action, kind];
  assert.deepEqual([about(hidden), about(open)], [['unsandboxed', 'deny_rule'], ['unsandboxed', 'deny_rule']], 'a secret changes nothing about what was refused');
  assert.equal(open.denials[0].target, plain);
  assert.match(hidden.denials[0].target, /^curl -d /);
  const failed = factsOf([toEvent(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ERROR', step_type: 'tool', tool_name: 'read_file', tool_info: { error: { type: 'x', message: `password=${secret}` } } } })), toEvent(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: `password=${secret}` } }))]);
  assert.ok(![hidden, failed].some((facts) => JSON.stringify([facts.denials, facts.toolSteps, facts.otherToolErrors, facts.resultError]).includes(secret)));
});

test('merged denials prefer the step label and fall back to the targetless label', () => {
  const raw = { kind: 'approval_unavailable', action: 'read_file', text: '' };
  const steps = [{ stepIndex: 8, name: 'read_file', path: 'a' }];
  const step = { ...raw, source: 'step', stepIndex: 8, label: 'inherited conflict' };
  const notice = { ...raw, source: 'notice', label: 'approval needed' };
  assert.equal(mergeDenials([notice, step], steps)[0].label, 'inherited conflict');
  assert.equal(mergeDenials([step, notice], steps)[0].label, 'inherited conflict');
  assert.equal(mergeDenials([{ ...step, label: undefined }, notice], steps)[0].label, 'approval needed');
  assert.ok(!Object.hasOwn(mergeDenials([{ ...step, label: undefined }], steps)[0], 'label'));
});

test('targetless evidence joins only its own kind, including ambiguous actions and missing targets', () => {
  const denied = { source: 'step', stepIndex: 1, kind: 'deny_rule', action: 'read_file', target: 'a' };
  const approval = { ...denied, stepIndex: 2, kind: 'approval_unavailable', target: 'b' };
  const notice = { source: 'notice', kind: approval.kind, action: denied.action, displayName: 'Read' };
  const rejected = { ...notice, source: 'request', kind: 'request_rejected' };
  for (const target of ['a', null]) {
    const step = { ...denied, target };
    for (const action of [null, denied.action]) {
      const refusal = { ...notice, action };
      assert.deepEqual(mergeDenials([step, refusal, rejected], []).map(({ kind }) => kind), [denied.kind, approval.kind, rejected.kind]);
      assert.deepEqual(mergeDenials([step, approval, refusal], []).map(({ kind, displayName }) => [kind, displayName]),
        [[denied.kind, null], [approval.kind, 'Read']]);
    }
  }
  assert.equal(mergeDenials([denied, { ...approval, target: denied.target }, notice], []).length, 2);
});

test('custom denial word matching handles acronym and digit boundaries, word order and punctuation', () => {
  const common = { kind: 'approval_unavailable', text: '' };
  const tool = 'CallMCPTool2Go';
  const target = `tool:${tool}`;
  const displayName = '2-go-tool_mcp call';
  const nearMiss = `${displayName}!`;
  const record = { ...common, source: 'denied_actions', action: 'custom' };
  const merged = mergeDenials([
    { ...common, source: 'step', action: 'custom', tool, target },
    { ...record, displayName: nearMiss },
    { ...record, displayName },
  ], []);
  assert.deepEqual(merged.map((entry) => [entry.action, entry.displayName, entry.target]), [
    ['custom', displayName, target],
    ['custom', nearMiss, null],
  ]);
});

test('a named custom record stays separate from a step refused under a different permission', () => {
  const cases = [
    ['run_command', 'command', 'RunCommand', 'command', 'tool:run_command'],
    ['send_mail', 'mcp', 'SendMail', null, 'custom/server'],
  ];
  for (const [tool, permission, name, action, target] of cases) {
    const refused = deniedStep(tool, `permission check failed for ${permission} "${target}": user denied permission for ${permission}(${target})`);
    const facts = factsOf([refused, resultEvent([{ action: 'custom', display_name: name }])]);
    const merged = mergeDenials(facts.denials, facts.toolSteps);
    assert.deepEqual(merged.map((entry) => [entry.action, entry.displayName, entry.tool, entry.target]), [
      [action, null, tool, target],
      ['custom', name, null, null],
    ]);
  }
});
