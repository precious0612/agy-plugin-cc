// SPDX-License-Identifier: Apache-2.0
/** @file Checks the needs of each job class, the offers of the adapters and the transport choice, which takes print mode for every job. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offers } from '../plugins/agy/scripts/lib/preflight.mjs';
import { CLASS_NEEDS, choose, needs } from '../plugins/agy/scripts/lib/transport-choice.mjs';
import { forAll } from './generators.mjs';

const JOB_CLASSES = ['review', 'gate', 'task-read-only', 'task-write', 'seed'];
const CAPABILITY_NAMES = ['settingsOverlay', 'outputSchema', 'slashSuppression', 'permissionsProbe', 'initFacts', 'protocolCancel', 'resume', 'model', 'effort', 'terminalSandbox', 'tokenUsage'];

const subsets = (items) => items.reduce((all, item) => [...all, ...all.map((subset) => [...subset, item])], [[]]);

test('IT4 check Transport choice: every job class takes print mode for every combination of offers', () => {
  const names = ['settingsOverlay', 'outputSchema', 'permissionsProbe', 'protocolCancel'];
  for (const jobClass of JOB_CLASSES) {
    for (const printCovers of subsets(names)) {
      for (const acpCovers of subsets(names)) {
        const offered = [
          { transport: 'print', covers: printCovers, gaps: [] },
          { transport: 'acp', covers: acpCovers, gaps: [] },
        ];
        assert.equal(choose(needs(jobClass, {}), offered), 'print', `${jobClass} ${printCovers} ${acpCovers}`);
        assert.equal(choose(needs(jobClass, {}), [...offered].reverse()), 'print');
      }
    }
  }
});

test('IT4-O1 (b): a write task stays in print mode whatever the offers', () => {
  forAll(500, 41, (random) => {
    const draw = () => CAPABILITY_NAMES.filter(() => random() < 0.5);
    const request = { model: random() < 0.5 ? 'm' : null, effort: random() < 0.5 ? 'high' : null, resume: random() < 0.5 ? 'id' : null };
    const offered = [
      { transport: 'acp', covers: CAPABILITY_NAMES, gaps: [] },
      { transport: 'print', covers: draw(), gaps: [] },
    ];
    const jobClass = JOB_CLASSES[Math.floor(random() * JOB_CLASSES.length)];
    assert.equal(choose(needs(jobClass, request), offered), 'print');
  });
});

test('the needs of each class name the overlay, the schema and the probe where the class needs them', () => {
  assert.deepEqual(needs('review', {}).required.sort(), ['initFacts', 'outputSchema', 'permissionsProbe', 'settingsOverlay', 'slashSuppression']);
  assert.deepEqual(needs('gate', {}).required, needs('review', {}).required);
  assert.deepEqual(needs('task-read-only', {}).required.sort(), ['initFacts', 'settingsOverlay', 'slashSuppression']);
  assert.ok(needs('seed', {}).required.includes('permissionsProbe'));
  assert.ok(!needs('seed', {}).required.includes('outputSchema'), 'the seed sends no schema');
  const write = needs('task-write', { resume: 'id', model: 'm', effort: 'max' });
  assert.deepEqual(write.preferred, ['protocolCancel']);
  for (const need of ['resume', 'model', 'effort', 'tokenUsage']) assert.ok(write.required.includes(need), need);
  for (const need of ['settingsOverlay', 'terminalSandbox']) assert.ok(!CLASS_NEEDS['task-write'].includes(need), `a write task runs under the user's own ${need}`);
  assert.deepEqual(needs('task-write', {}).required, [...CLASS_NEEDS['task-write']]);
  for (const jobClass of JOB_CLASSES.filter((name) => name !== 'task-write')) assert.deepEqual(needs(jobClass, { model: 'm' }).preferred, []);
  assert.deepEqual(needs('unknown', {}), { jobClass: 'unknown', required: [], preferred: [] });
});

test('IT4 check Shipped table: no verified entry; every fake job on 1.5.25 takes print with reasons', () => {
  for (const [kind, permissionProfile] of [['review', 'review-read-only'], ['gate', 'review-read-only'], ['seed', 'transfer-seed'], ['task', 'task-write'], ['task', 'task-read-only']]) {
    const offered = offers({ kind, permissionProfile, model: null, effort: null, resume: null }, null);
    const acp = offered.find((offer) => offer.transport === 'acp');
    const print = offered.find((offer) => offer.transport === 'print');
    assert.deepEqual(acp.covers, [], 'the ACP adapter covers nothing without a verified entry');
    assert.ok(acp.gaps.length > 0);
    assert.ok(acp.gaps.every((gap) => /no verified transport-table entry/.test(gap.reason)));
    const required = needs(kind === 'task' ? permissionProfile : kind, {}).required;
    assert.ok(required.every((need) => print.covers.includes(need)), `print covers every need of ${permissionProfile}`);
    assert.equal(choose(needs(kind, {}), offered), 'print');
  }
  const write = offers({ kind: 'task', permissionProfile: 'task-write' }, null).find((offer) => offer.transport === 'print');
  assert.deepEqual(write.gaps.map((gap) => gap.need), ['protocolCancel'], 'print mode lacks only protocol cancel');
});
