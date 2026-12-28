// SPDX-License-Identifier: Apache-2.0
/** @file Checks when an earlier conversation may go on, over all attempts that belong to it and not only the last one. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFor } from '../plugins/agy/scripts/lib/attempt-rule.mjs';

const CONVERSATION = '00000000-0000-4000-8000-000000000001';
const ran = (attempt, code = 'completed') => [{ kind: 'spawned', attempt }, { kind: 'received', attempt }, { kind: 'ended', attempt, code }];
const leaving = (path, { conversationId = CONVERSATION, writers = 'stopped', check = { written: { count: 0 } } } = {}) => ({ content: { given: { project: { files: [{ path }] } }, report: { state: 'ran', writers, facts: { conversationId } } }, check });
const NOTHING = Object.freeze({ content: null, check: null });

// The third attempt goes on with the second one, which went on with the first one. The fourth is a conversation of its own.
const forms = [[1, null], [2, { attempt: 1 }], [3, { attempt: 2 }], [4, null]].map(([attempt, resume]) => ({ task: { attempt }, resume }));
const goingOn = ({ records = [...ran(1), ...ran(2)], left = {}, closed = null } = {}) => {
  const answers = { 1: leaving('first.txt'), 2: leaving('second.txt'), 4: leaving('other.txt'), ...left };
  return conversationFor({ view: { forms }, records }, { attempt: 3, resume: 2 }, (attempt) => answers[attempt], (path) => path === closed);
};

test('a conversation goes on only when every attempt of it ended within its rights and left what it was offered', () => {
  const fine = { ok: true, conversation: CONVERSATION };
  assert.deepEqual(goingOn(), fine);
  // The attempt that asks and a conversation of its own say nothing about this one.
  assert.deepEqual(goingOn({ records: [...ran(1), ...ran(2), { kind: 'spawned', attempt: 3 }, ...ran(4, 'foreign_step')], left: { 4: NOTHING }, closed: 'other.txt' }), fine);
  // Without a project there is no copy that a run could have changed, and no check of one.
  const plain = leaving('');
  assert.deepEqual(goingOn({ left: { 1: { content: { ...plain.content, given: { project: null } }, check: null } } }), fine);
  const unavailable = {
    'the first attempt has no known end': { records: [...ran(1).slice(0, 2), ...ran(2)] },
    'the first attempt left its rights': { records: [...ran(1, 'foreign_step'), ...ran(2)] },
    'the last attempt left its rights': { records: [...ran(1), ...ran(2, 'foreign_step')] },
    'only the first attempt got its text': { records: [...ran(1), ...ran(2).filter(({ kind }) => kind !== 'received')] },
    'what the first attempt left cannot be read': { left: { 1: NOTHING } },
    'agy named no conversation': { left: { 2: leaving('second.txt', { conversationId: null }) } },
    'a program of the first attempt may still run': { left: { 1: leaving('first.txt', { writers: 'unproven' }) } },
    'a program of the last attempt may still run': { left: { 2: leaving('second.txt', { writers: 'unproven' }) } },
    'the first attempt changed what it could only read': { left: { 1: leaving('first.txt', { check: { written: { count: 1 } } }) } },
    'nobody can tell what the first attempt changed': { left: { 1: leaving('first.txt', { check: { written: null } }) } },
    'the check of the first attempt is gone or was changed': { left: { 1: leaving('first.txt', { check: null }) } },
  };
  for (const [name, change] of Object.entries(unavailable)) assert.equal(goingOn(change).code, 'resume_unavailable', name);
  for (const closed of ['first.txt', 'second.txt']) assert.equal(goingOn({ closed }).code, 'resume_outdated', closed);
});
