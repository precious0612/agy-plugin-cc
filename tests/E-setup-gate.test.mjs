// SPDX-License-Identifier: Apache-2.0
/** @file Checks the gate flags of setup: enable with its four refusals and its turn mark, disable, the failure policy and the pairs. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ACTIVE, GATE_GRAMMAR, applyGateFlags } from '../plugins/agy/scripts/lib/setup-gate.mjs';
import { readConfig, readGate, readNewestMark } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { keyOf } from '../plugins/agy/scripts/lib/workspace.mjs';
import { makeTempDir } from './helpers.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';

const setupContext = (t, fields = {}) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo, env: { ...process.env, HOME: base } });
  writeFileSync(join(repo, 'dirty.txt'), 'dirty\n');
  const stateRoot = join(base, 'data', 'agy-inline', 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  return {
    stateRoot,
    workspace: { root: repo, key: keyOf(repo) },
    gitRoot: true,
    stateRootInside: false,
    sessionId: SESSION,
    hooksActive: true,
    grants: [],
    disclosureVersion: 'abcdef0123456789',
    now: '2026-12-10T09:00:00.000Z',
    ...fields,
  };
};

test('the gate grammar names the pairs and the policy values', () => {
  assert.equal(ACTIVE, true);
  assert.deepEqual(GATE_GRAMMAR.flags, ['enable-review-gate', 'disable-review-gate']);
  assert.deepEqual(GATE_GRAMMAR.values['review-gate-failure'], ['block', 'allow']);
});

test('gate enablement: enable writes gate.json and the next mark; disable removes gate.json', async (t) => {
  const context = setupContext(t);
  const enabled = await applyGateFlags({ 'enable-review-gate': true }, context);
  assert.equal(enabled.gate, 'enabled');
  assert.equal(enabled.markNumber, 1);
  assert.deepEqual(enabled.actionsTaken, ['gate_enabled', 'turn_mark_taken']);
  assert.deepEqual(enabled.disclosure, { workspaceRoot: context.workspace.root, failurePolicy: 'block', version: 'abcdef0123456789' });
  assert.deepEqual(readGate(context.stateRoot, context.workspace.key).value, { schemaVersion: 1, enabledAt: context.now, disclosureVersion: 'abcdef0123456789' });
  const turnMark = readNewestMark(context.stateRoot, context.workspace.key, SESSION);
  assert.equal(turnMark.mark.writer, 'setup');
  assert.deepEqual(turnMark.mark.paths.map((entry) => entry.path), ['dirty.txt']);
  const again = await applyGateFlags({ 'enable-review-gate': true }, { ...context, now: '2026-12-10T10:00:00.000Z' });
  assert.equal(again.markNumber, 2);
  assert.equal(readGate(context.stateRoot, context.workspace.key).value.enabledAt, '2026-12-10T10:00:00.000Z');
  const disabled = await applyGateFlags({ 'disable-review-gate': true }, context);
  assert.equal(disabled.gate, 'disabled');
  assert.equal(readGate(context.stateRoot, context.workspace.key).status, 'absent');
  assert.equal((await applyGateFlags({ 'disable-review-gate': true }, context)).gate, 'unchanged');
});

test('gate enablement: --review-gate-failure writes config.json whole; both flags of a pair fail', async (t) => {
  const context = setupContext(t);
  const policy = await applyGateFlags({ 'review-gate-failure': 'allow' }, context);
  assert.equal(policy.policyWritten, 'allow');
  assert.deepEqual(policy.actionsTaken, ['failure_policy_written']);
  assert.equal(readConfig(context.stateRoot, context.workspace.key).value.failurePolicy, 'allow');
  const enabled = await applyGateFlags({ 'enable-review-gate': true }, context);
  assert.equal(enabled.disclosure.failurePolicy, 'allow');
  const both = await applyGateFlags({ 'enable-review-gate': true, 'disable-review-gate': true }, context);
  assert.equal(both.usageError.type, 'usage_error');
  assert.equal(both.gate, 'unchanged');
  assert.equal((await applyGateFlags({ 'review-gate-failure': 'never' }, context)).usageError.type, 'usage_error');
  writeFileSync(join(context.stateRoot, 'workspaces', context.workspace.key, 'config.json'), '{"schemaVersion":1,"failurePolicy":"allow","note":"kept"}');
  await applyGateFlags({ 'review-gate-failure': 'block' }, context);
  assert.deepEqual(JSON.parse(readFileSync(join(context.stateRoot, 'workspaces', context.workspace.key, 'config.json'), 'utf8')), { schemaVersion: 1, failurePolicy: 'block' });
});

test('IT6 Gate files and trust: setup refuses the toggle in each of its four cases and writes nothing', async (t) => {
  const cases = [
    ['hooks_inactive', { hooksActive: false }, []],
    ['covering_grant', { grants: [{ source: 'allowWrite', file: 'user', folder: '/x' }, { source: 'tmpdir', file: null, folder: '/tmp' }] }, ['allowWrite', 'tmpdir']],
    ['no_git_root', { gitRoot: false }, []],
    ['state_root_in_workspace', { stateRootInside: true }, []],
  ];
  for (const [reason, fields, sources] of cases) {
    const context = setupContext(t, fields);
    const refused = await applyGateFlags({ 'enable-review-gate': true, 'review-gate-failure': 'allow' }, context);
    assert.deepEqual(refused.refusal, { reason, sources }, reason);
    assert.equal(refused.gate, 'unchanged');
    assert.equal(readGate(context.stateRoot, context.workspace.key).status, 'absent', reason);
    assert.equal(readConfig(context.stateRoot, context.workspace.key).status, 'absent', reason);
  }
});

test('IT6 Disclosure (gate): the enable result carries the disclosure facts and gate.json stores its version', async (t) => {
  const context = setupContext(t, { disclosureVersion: 'feedfacefeedface' });
  const enabled = await applyGateFlags({ 'enable-review-gate': true }, context);
  assert.equal(enabled.disclosure.version, 'feedfacefeedface');
  assert.equal(readGate(context.stateRoot, context.workspace.key).value.disclosureVersion, 'feedfacefeedface');
});
