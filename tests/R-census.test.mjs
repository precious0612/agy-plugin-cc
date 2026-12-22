// SPDX-License-Identifier: Apache-2.0
/** @file Checks the tool table per agy version and the tool census of the codec: classes, open steps, denials by kind and fan-out. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toEvent, toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { tableFor, toolClass } from '../plugins/agy/scripts/lib/agy-tools.mjs';
import { forAll, randomString } from './generators.mjs';

const stepLine = (index, state, name, extra = {}) =>
  JSON.stringify({ event: 'step_update', step_update: { step_index: index, state, step_type: 'tool', tool_name: name, tool_info: { name, parameters: extra.parameters ?? {}, ...(extra.error ? { error: extra.error } : {}) }, ...(extra.subagent ? { subagent_info: extra.subagent } : {}) } });

const factsOf = (lines, version = '1.5.20') =>
  toFacts({ events: lines.map(toEvent), exit: { code: 0, signal: null }, decodeFailures: 0, stderrTail: '', agyVersion: version, drain: null });

test('the tool table distinguishes file reads, effects, web tools, fan-out and unknown tools', () => {
  assert.equal(toolClass('1.5.20', 'read_file'), 'read');
  assert.equal(toolClass('1.5.20', 'write_file'), 'effect');
  assert.equal(toolClass('1.5.25', 'run_command'), 'effect');
  assert.equal(toolClass('1.5.20', 'invoke_subagent'), 'fanout');
  assert.equal(toolClass('1.5.20', 'write_to_file'), 'unknown', 'the init list name is not a step name');
  assert.equal(toolClass('1.5.20', null), 'unknown');
  assert.equal(tableFor('1.5.27').version, '1.5.25', 'a newer version uses the newest entry below it');
  assert.equal(tableFor('1.4.0').version, '1.5.20', 'an older version uses the oldest entry');
  assert.equal(tableFor('unknown').exact, false);
  forAll(300, 41, (random) => {
    const name = randomString(random, 'abcdefghijklmnopqrstuvwxyz_', 20);
    assert.ok(['read', 'effect', 'web', 'fanout', 'unknown'].includes(toolClass('1.5.20', name)));
  });
});

test('page reads and searches stay web steps in every covered version, with denials only when evidenced', () => {
  for (const version of ['1.5.20', '1.5.25', '1.5.32']) {
    const facts = factsOf([
      stepLine(1, 'DONE', 'read_url_content'),
      stepLine(2, 'ERROR', 'search_web', { error: { type: 'TOOL_ERROR', message: 'permission check failed for custom "tool:search_web": user denied permission for custom(tool:search_web)' } }),
      stepLine(3, 'ERROR', 'search_web', { error: { type: 'TOOL_ERROR', message: 'service unavailable' } }),
    ], version);
    assert.deepEqual(facts.toolSteps.map(({ toolClass, lastState, path }) => [toolClass, lastState, path]), [
      ['web', 'done', null], ['web', 'error', null], ['web', 'error', null],
    ]);
    assert.deepEqual(facts.denials.map(({ action, stepIndex }) => [action, stepIndex]), [['custom', 2]]);
    assert.deepEqual(facts.otherToolErrors.map(({ stepIndex }) => stepIndex), [3]);
  }
});

test('IT2 check Tool census: DONE, open and ERROR steps keep their class, last state and path, and errors split into denials and notices', () => {
  const facts = factsOf([
    stepLine(1, 'ACTIVE', 'write_file', { parameters: { TargetFile: '/repo/a.txt' } }),
    stepLine(1, 'DONE', 'write_file', { parameters: { TargetFile: '/repo/a.txt' } }),
    stepLine(2, 'ACTIVE', 'run_command', { parameters: { CommandLine: 'sleep 60' } }),
    stepLine(3, 'ERROR', 'run_command', { error: { type: 'TOOL_ERROR', message: 'refused for an unknown reason' } }),
    stepLine(4, 'ERROR', 'write_file', { error: { type: 'TOOL_ERROR', message: 'Permission denied. Matches user-configured deny rule.' } }),
    stepLine(5, 'ERROR', 'read_file', { parameters: { Path: '/repo/missing' }, error: { type: 'TOOL_ERROR', message: 'file not found' } }),
    stepLine(6, 'DONE', 'view_file'),
    stepLine(7, 'DONE', 'helper', { subagent: { type: 'browser', role: 'reader', workspaces: ['file:///elsewhere'] } }),
  ]);
  const byIndex = Object.fromEntries(facts.toolSteps.map((step) => [step.stepIndex, step]));
  assert.deepEqual([byIndex[1].toolClass, byIndex[1].lastState, byIndex[1].open, byIndex[1].path], ['effect', 'done', false, '/repo/a.txt']);
  assert.deepEqual([byIndex[2].lastState, byIndex[2].open], ['active', true]);
  assert.equal(byIndex[6].toolClass, 'unknown');
  assert.equal(byIndex[7].toolClass, 'fanout', 'a step with subagent_info is fan-out whatever its name');
  assert.deepEqual(facts.denials.map((denial) => [denial.stepIndex, denial.kind]), [[4, 'deny_rule']]);
  assert.deepEqual(facts.otherToolErrors.map((error) => error.stepIndex), [3, 5], 'the outcome rules turn the ERROR effect step 3 into a denial');
  assert.deepEqual(facts.subagents, [{ stepIndex: 7, type: 'browser', role: 'reader', workspaces: ['file:///elsewhere'] }]);
  const census = Object.fromEntries(facts.census.map((entry) => [entry.name, entry]));
  assert.deepEqual(census.run_command, { name: 'run_command', toolClass: 'effect', count: 2, done: 0, open: 1, errors: 1 });
});
