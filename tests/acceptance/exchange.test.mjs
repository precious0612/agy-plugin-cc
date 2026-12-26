// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the task text of a caller and the answer of the agent cross the plugin unchanged. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskKind } from '../../plugins/agy/scripts/lib/kind-task.mjs';
import { resultPayload } from '../../plugins/agy/scripts/lib/render-result.mjs';
import { parseTaskArgs } from '../../plugins/agy/scripts/lib/task-request.mjs';
import { forAll } from '../generators.mjs';
import { nameOf } from './requirements.mjs';

const textsIn = (value) => {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
};

test(nameOf('S1-08'), { todo: true }, () => {
  // WHY: the length shows a cut, and stays below the size at which a result may arrive in parts.
  const answer = `First line\n\n  "zweite Zeile" 变更\n${'x'.repeat(20_000)}\nlast line\n`;
  const outcome = { state: 'completed', failureClass: null };
  const facts = { response: answer, toolSteps: [], subagents: [], conversationId: 'conversation-1' };
  const jobId = 'task-a-000001';
  const { payload, renderInput } = taskKind.buildResult({ jobId, request: { profile: 'task-read-only', workspaceRoot: '/work/repo' }, facts, outcome, nonce: '1234567890abcdef' });
  assert.ok(textsIn(payload).includes(answer), 'the stored record holds the answer');
  const machineResult = resultPayload({ id: jobId, kind: 'task', state: 'completed' }, { result: { kind: 'task', outcome, facts, renderInput, ...payload } });
  assert.ok(textsIn(machineResult).includes(answer), 'the machine result holds the answer');
});

test(nameOf('S4-01'), { todo: true }, () => {
  const spaces = [' ', '\t', '\n', '\r\n', '\u00a0', ''];
  const words = ['fix', '"quoted"', "it's", '`code`', '变更', '$(literal)', '\\n', 'é'];
  forAll(200, 1301, (random) => {
    const pick = (items) => items[Math.floor(random() * items.length)];
    const text = [pick(spaces), pick(words), pick(spaces), pick(words), pick(spaces), pick(spaces)].join('');
    assert.equal(parseTaskArgs(text).value.taskText, text);
  });
});
