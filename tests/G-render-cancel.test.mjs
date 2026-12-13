// SPDX-License-Identifier: Apache-2.0
/** @file Checks the cancel rendering of each path of the cancel chain. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderCancel } from '../plugins/agy/scripts/lib/render-cancel.mjs';
import { detailedView } from './fixtures/state/G-view-fixtures.mjs';

const cancelView = (cancelPath, fields = {}) => ({ ...detailedView(fields), cancelPath, kindLabel: 'rescue', ...fields });

test('Cancel content: a requested cancel names the stopping phase and points to status, never to a stop', () => {
  const view = cancelView('requested', { id: 'task-a-b', kind: 'task' });
  assert.equal(renderCancel(view), '# Cancel\nCancel requested for task-a-b (rescue). Phase: stopping.\nOwner: this session\nCheck /agy:status task-a-b for the terminal state.\n');
  assert.doesNotMatch(renderCancel(view), /\bstopped\b|Cancelled /);
});

test('Cancel content: a job that ended before the cancel, a revoked ticket and a repeated cancel each get their line', () => {
  assert.match(renderCancel(cancelView('finished', { id: 'task-a-b', state: 'completed', terminal: true })), /^Job task-a-b had finished before the cancel: completed\.$/m);
  assert.match(renderCancel(cancelView('revoked', { id: 'task-c-d', state: 'awaiting-launch' })), /^Ticket task-c-d revoked before its launch\.$/m);
  const repeated = renderCancel(cancelView('repeated', { id: 'task-e-f', state: 'cancelled', phase: 'stopping' }));
  assert.match(repeated, /^Cancel already requested for task-e-f \(rescue\)\. State: cancelled\. Phase: stopping\.$/m);
  assert.match(repeated, /^Check \/agy:status task-e-f for the terminal state\.$/m);
});

test('Explicit ids: a cancel of another session job shows the owner and the ownership notice', () => {
  const view = cancelView('requested', { id: 'task-g-h', context: { relation: 'other session', ownerShortId: 'bbbbbbbb', notices: ['Job task-g-h belongs to another session bbbbbbbb'] } });
  const text = renderCancel(view);
  assert.match(text, /^Owner: another session bbbbbbbb$/m);
  assert.ok(text.endsWith('Notices:\n- Job task-g-h belongs to another session bbbbbbbb\n'));
});
