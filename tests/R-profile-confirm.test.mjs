// SPDX-License-Identifier: Apache-2.0
/** @file Checks the read-only review profile: its overlay, its expectations, its request table and the confirmation of probe and init facts. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toProbeFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { confirm, confirmProbe } from '../plugins/agy/scripts/lib/agy-profiles-confirm.mjs';
import { expectations, overlay, requestTable } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import { forAll } from './generators.mjs';

const FIXED = ['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', 'unsandboxed(*)'];
const IDENTITY = { size: 10, mtimeMs: 1, dev: 2, ino: 3 };
const CHECK = { profile: 'review-read-only', cwd: '/repo', schema: true };
const runSpec = (overrides = {}) => ({ permissionProfile: 'review-read-only', cwd: '/repo', spawn: { agyPath: '/bin/agy', version: '1.5.25', identity: IDENTITY }, ...overrides });
const init = (overrides = {}) => ({ kind: 'init', cwd: '/repo', permissionMode: 'request-review', model: 'm', agent: null, toolCount: 60, schemaAccepted: true, ...overrides });
const probe = (overrides = {}) => ({ readable: true, rules: [], status: 'SUCCESS', numTurns: 0, conversationId: '', globalAllow: ['read_url(*)'], globalAsk: [], globalDeny: [...FIXED, 'read_file(/secret/*)'], expectedDeny: [...FIXED, 'read_file(/secret/*)'], exit: { code: 0, signal: null }, identity: IDENTITY, ...overrides });
const facts = (verdict) => verdict.problems.map((entry) => entry.fact);

test('IT2 check Run arguments: the overlay pins default mode, request-review, no outside access and the five rules plus the user deny rules', () => {
  const settings = overlay('review-read-only', { deny: ['read_file(/secret/*)', 'command(*)'] });
  assert.deepEqual(settings, {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { allow: ['read_url(*)'], ask: [], deny: [...FIXED, 'read_file(/secret/*)'] },
  });
  assert.deepEqual(settings.permissions.allow, ['read_url(*)']);
  assert.equal(requestTable('review-read-only').answers, false);
  assert.ok(requestTable('review-read-only').rows.some((row) => row.request === 'wait_for_input' && row.handling === 'incomplete_run'));
  const expected = expectations('review-read-only', '1.5.25');
  assert.deepEqual(expected.probe, { status: 'SUCCESS', numTurns: 0, conversationId: '', allow: ['read_url(*)'], ask: [], deny: FIXED });
  assert.deepEqual(expected.init.savedPermissionModes, ['always-proceed', 'proceed-in-sandbox']);
});

test('IT2 check Profile confirmation: matching probe and init facts pass, every mismatch fails with its fact', () => {
  assert.deepEqual(confirm(CHECK, probe(), init(), runSpec()), { ok: true, problems: [], savedPermission: null });
  assert.deepEqual(facts(confirm(CHECK, null, init({ cwd: '/elsewhere' }), runSpec())), ['init.cwd']);
  assert.deepEqual(facts(confirm(CHECK, null, init({ agent: 'marker-agent' }), runSpec())), ['init.agent']);
  assert.deepEqual(facts(confirm(CHECK, null, init({ schemaAccepted: false }), runSpec())), ['init.json_schema']);
  assert.deepEqual(facts(confirm(CHECK, null, init({ permissionMode: 'accept-edits' }), runSpec())), ['init.permission_mode']);
  assert.deepEqual(facts(confirm(CHECK, null, null, runSpec())), ['init']);
  assert.deepEqual(facts(confirm(CHECK, probe({ identity: { ...IDENTITY, ino: 9 } }), init(), runSpec())), ['identity'], 'the review spawn must use the binary of the probe spawn');
  assert.deepEqual(facts(confirm(CHECK, null, init(), runSpec({ spawn: { version: 'unknown', identity: IDENTITY } }))), ['identity']);
});

test('IT4-O7: a saved always-proceed or proceed-in-sandbox value passes the review init check and is recorded; strict fails', () => {
  for (const mode of ['always-proceed', 'proceed-in-sandbox']) {
    assert.deepEqual(confirm(CHECK, null, init({ permissionMode: mode }), runSpec()), { ok: true, problems: [], savedPermission: mode });
  }
  const strict = confirm(CHECK, null, init({ permissionMode: 'strict' }), runSpec());
  assert.equal(strict.ok, false);
  assert.equal(strict.savedPermission, 'strict');
});

test('the probe check fails closed on unreadable output, a missed bound, a model turn, a conversation and a missing deny rule', () => {
  assert.deepEqual(confirmProbe(CHECK, probe(), runSpec()).ok, true);
  assert.deepEqual(confirmProbe(CHECK, probe({ readable: false }), runSpec()).problems, [{ fact: 'probe.output', expected: 'readable probe output', found: 'unreadable probe output' }]);
  assert.deepEqual(confirmProbe(CHECK, probe({ missedBound: true }), runSpec()).problems[0].found, 'no probe result within the bound');
  assert.deepEqual(facts(confirmProbe(CHECK, probe({ numTurns: 1, conversationId: 'c-1' }), runSpec())), ['probe.num_turns', 'probe.conversation_id']);
  assert.deepEqual(facts(confirmProbe(CHECK, probe({ globalDeny: FIXED }), runSpec())), ['probe.global_deny'], 'the user deny rule must reach the global list');
  for (const rule of FIXED) {
    const globalDeny = [...FIXED.filter((fixed) => fixed !== rule), 'read_file(/secret/*)', 'unsandboxed(other-target)'];
    const verdict = confirmProbe(CHECK, probe({ globalDeny }), runSpec());
    assert.deepEqual(verdict.problems, [{ fact: 'probe.global_deny', expected: [rule], found: 'rules missing from the global deny list' }], `the fixed rule ${rule} must reach the global list`);
  }
  assert.deepEqual(facts(confirmProbe(CHECK, probe({ status: 'ERROR' }), runSpec())), ['probe.status']);
  assert.throws(() => confirm({ profile: 'no-such-profile' }, null, init(), runSpec()), /not available/);
});

test('personal-account answers confirm sandboxed reviews, denied reviews and seeds only with write_file(*) present', () => {
  const sandboxedDeny = Object.freeze(['write_file(*)', 'mcp(*)', 'execute_url(*)']);
  const reviewAllow = Object.freeze(['read_url(*)']);
  const samples = [
    [{ profile: CHECK.profile, commandMode: 'sandboxed' }, { allow: reviewAllow, deny: sandboxedDeny }],
    [{ profile: CHECK.profile, commandMode: 'denied' }, { allow: reviewAllow, deny: [...sandboxedDeny, 'command(*)'] }],
    [{ profile: 'transfer-seed' }, { deny: [...sandboxedDeny, 'command(*)', 'read_file(*)', 'read_url(*)'] }],
  ];
  const parsed = (permissions) => toProbeFacts(JSON.stringify({
    status: 'SUCCESS', num_turns: 0, command: { data: { permissions: [{ scope: 'global', ...permissions }] } },
  }));
  for (const [check, permissions] of samples) {
    const label = check.commandMode ?? check.profile;
    assert.equal(confirmProbe(check, parsed(permissions), runSpec()).ok, true, label);
    const deny = permissions.deny.filter((rule) => rule !== 'write_file(*)');
    const verdict = confirmProbe(check, parsed({ ...permissions, deny }), runSpec());
    assert.equal(verdict.ok, false, label);
    assert.deepEqual(verdict.problems.map(({ fact, expected }) => [fact, expected]), [['probe.global_deny', ['write_file(*)']]], label);
  }
});

test('property: every reported subset requires all ordinary denies and either all or none of the unsandboxed denies', () => {
  const profiles = Object.freeze([
    Object.freeze({ profile: CHECK.profile, commandMode: 'sandboxed' }),
    Object.freeze({ profile: CHECK.profile, commandMode: 'denied' }),
    Object.freeze({ profile: 'transfer-seed' }),
  ]);
  const actions = Object.freeze(['unsandboxed', 'read_file', 'command', 'mcp']);
  const isUnsandboxed = (rule) => rule.startsWith('unsandboxed(');
  forAll(600, 4401, (random, index) => {
    const check = profiles[index % profiles.length];
    const userRules = () => Object.freeze(Array.from({ length: Math.floor(random() * 7) }, () => {
      const action = actions[Math.floor(random() * actions.length)];
      return `${action}(target-${Math.floor(random() * 10)})`;
    }));
    const { allow, ask, deny } = overlay(check.profile, { deny: userRules(), ask: userRules() }, check).permissions;
    const keep = random();
    const reported = Object.freeze(deny.filter(() => random() < keep));
    const ordinary = (rules) => rules.filter((rule) => !isUnsandboxed(rule)).length;
    const reportedUnsandboxed = reported.length - ordinary(reported);
    const expectedUnsandboxed = deny.length - ordinary(deny);
    const fails = ordinary(reported) < ordinary(deny)
      || (reportedUnsandboxed > 0 && reportedUnsandboxed < expectedUnsandboxed);
    const verdict = confirmProbe(check, probe({ expectedDeny: deny, globalDeny: reported, globalAllow: allow, globalAsk: ask }), runSpec());
    assert.equal(verdict.ok, !fails, JSON.stringify({ check, deny, reported, problems: verdict.problems }));
  });
});

test('only seed denies must be included when the overlay omits allow and ask', () => {
  const seed = { profile: 'transfer-seed' };
  const deny = overlay(seed.profile, { deny: [] }).permissions.deny;
  const facts = { ...probe(), expectedDeny: deny, globalDeny: [...deny, 'extra'], globalAsk: ['ask'], globalAllow: ['allow'] };
  assert.equal(confirmProbe(seed, facts, {}).ok, true);
  assert.equal(confirmProbe(seed, { ...facts, globalDeny: deny.slice(1) }, {}).ok, false);
});
