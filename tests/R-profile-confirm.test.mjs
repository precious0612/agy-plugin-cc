// SPDX-License-Identifier: Apache-2.0
/** @file Checks the read-only review profile: its overlay, its expectations, its request table and the confirmation of probe and init facts. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toProbeFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { confirm, confirmProbe } from '../plugins/agy/scripts/lib/agy-profiles-confirm.mjs';
import { expectations, overlay, requestTable } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import { forAll } from './generators.mjs';

const UNSANDBOXED = 'unsandboxed(*)';
const FIXED = Object.freeze(['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', UNSANDBOXED]);
const IDENTITY = { size: 10, mtimeMs: 1, dev: 2, ino: 3 };
const CHECK = { profile: 'review-read-only', cwd: '/repo', schema: true };
const runSpec = (overrides = {}) => ({ permissionProfile: 'review-read-only', cwd: '/repo', spawn: { agyPath: '/bin/agy', version: '1.5.25', identity: IDENTITY }, ...overrides });
const init = (overrides = {}) => ({ kind: 'init', cwd: '/repo', permissionMode: 'request-review', model: 'm', agent: null, toolCount: 60, schemaAccepted: true, ...overrides });
const probe = (overrides = {}) => ({ readable: true, status: 'SUCCESS', numTurns: 0, conversationId: '', globalAllow: ['read_url(*)'], globalAsk: [], globalDeny: [...FIXED, 'read_file(/secret/*)'], expectedAllow: ['read_url(*)'], expectedDeny: [...FIXED, 'read_file(/secret/*)'], exit: { code: 0, signal: null }, identity: IDENTITY, ...overrides });
const facts = (verdict) => verdict.problems.map((entry) => entry.fact);
const parsePermissions = (...permissions) => toProbeFacts(JSON.stringify({
  status: 'SUCCESS', num_turns: 0, command: { data: { permissions } },
}));

test('IT2 check Run arguments: the overlay pins default mode, request-review, no outside access and the five rules plus the user deny rules, and grants nothing', () => {
  const settings = overlay('review-read-only', { allow: ['command(git status)', 'read_url(docs.example)', 'mcp(*)'], deny: ['read_file(/secret/*)', 'command(*)'] });
  assert.deepEqual(settings, {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { allow: ['read_url(docs.example)'], ask: [], deny: [...FIXED, 'read_file(/secret/*)'] },
  });
  assert.deepEqual(overlay('review-read-only', {}).permissions.allow, []);
  assert.equal(requestTable('review-read-only').answers, false);
  assert.ok(requestTable('review-read-only').rows.some((row) => row.request === 'wait_for_input' && row.handling === 'incomplete_run'));
  const expected = expectations('review-read-only', '1.5.25');
  assert.deepEqual(expected.probe, { status: 'SUCCESS', numTurns: 0, conversationId: '', ask: [], deny: FIXED });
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
  const globalDenyWithoutUnsandboxed = probe().globalDeny.filter((rule) => rule !== UNSANDBOXED);
  assert.equal(confirmProbe(CHECK, probe({ globalDeny: globalDenyWithoutUnsandboxed }), runSpec()).ok, true);
  for (const rule of FIXED) {
    const globalDeny = [...FIXED.filter((fixed) => fixed !== rule), 'read_file(/secret/*)', 'unsandboxed(other-target)'];
    const verdict = confirmProbe(CHECK, probe({ globalDeny }), runSpec());
    assert.deepEqual(verdict.problems, [{ fact: 'probe.global_deny', expected: [rule], found: 'rules missing from the global deny list' }], `the fixed rule ${rule} must reach the global list`);
  }
  assert.deepEqual(facts(confirmProbe(CHECK, probe({ status: 'ERROR' }), runSpec())), ['probe.status']);
  assert.throws(() => confirm({ profile: 'no-such-profile' }, null, init(), runSpec()), /not available/);
});

test('personal-account answers require write_file(*) and require the unsandboxed deny when a shared allow reports it', () => {
  const sandboxedDeny = Object.freeze(['write_file(*)', 'mcp(*)', 'execute_url(*)']);
  const reviewAllow = Object.freeze(['read_url(*)']);
  const samples = [
    [{ profile: CHECK.profile, commandMode: 'sandboxed' }, { allow: reviewAllow, deny: sandboxedDeny }, { expectedAllow: reviewAllow }],
    [{ profile: CHECK.profile, commandMode: 'denied' }, { allow: reviewAllow, deny: [...sandboxedDeny, 'command(*)'] }, { expectedAllow: reviewAllow }],
    [{ profile: 'transfer-seed' }, { deny: [...sandboxedDeny, 'command(*)', 'read_file(*)', 'read_url(*)'] }],
  ];
  const shared = Object.freeze({ scope: 'shared', allow: Object.freeze([UNSANDBOXED]) });
  for (const [check, permissions, expectedLists] of samples) {
    const label = check.commandMode ?? check.profile;
    const global = Object.freeze({ scope: 'global', ...permissions });
    assert.equal(confirmProbe(check, { ...parsePermissions(global), ...expectedLists }, runSpec()).ok, true, label);
    const deny = permissions.deny.filter((rule) => rule !== 'write_file(*)');
    const verdict = confirmProbe(check, { ...parsePermissions({ ...global, deny }), ...expectedLists }, runSpec());
    assert.equal(verdict.ok, false, label);
    assert.deepEqual(verdict.problems.map(({ fact, expected }) => [fact, expected]), [['probe.global_deny', ['write_file(*)']]], label);

    const withSharedAllow = confirmProbe(check, { ...parsePermissions(global, shared), ...expectedLists }, runSpec());
    assert.equal(withSharedAllow.ok, false, label);
    assert.deepEqual(withSharedAllow.problems.map(({ fact, expected }) => [fact, expected]), [['probe.global_deny', [UNSANDBOXED]]], label);
  }
});

test('the probe trims expected web rules and treats missing expected lists as empty', () => {
  const expected = expectations(CHECK.profile, '1.5.25');
  assert.equal(confirmProbe(expected, probe({ expectedAllow: [' \tread_url(*)  '] }), runSpec()).ok, true);
  const report = probe({ expectedAllow: undefined, globalAsk: ['read_url(*)'] });
  assert.deepEqual(facts(confirmProbe(expected, report, runSpec())), ['probe.global_allow', 'probe.global_ask']);
  assert.deepEqual(facts(confirm(CHECK, report, init(), runSpec())), ['probe.global_allow', 'probe.global_ask']);
});

test('a command grant fails the probe even when the expected allow list contains it', () => {
  const allow = ['command(ls)'];
  const verdict = confirmProbe(CHECK, probe({ globalAllow: allow, expectedAllow: allow }), runSpec());
  assert.deepEqual(facts(verdict), ['probe.global_allow']);
});

test('a sandboxed read-only task rejects a global ask even when the expected ask list contains it', () => {
  const profile = 'task-read-only';
  const ask = ['read_url(*)'];
  const report = probe({ globalAsk: ask, expectedAsk: ask });
  const verdict = confirmProbe({ profile, commandMode: 'sandboxed' }, report, runSpec({ permissionProfile: profile }));
  assert.deepEqual(facts(verdict), ['probe.global_ask']);
});

test('property: every report requires all ordinary global denies and all unsandboxed global denies if the action appears anywhere', () => {
  const profiles = Object.freeze([
    Object.freeze({ profile: CHECK.profile, commandMode: 'sandboxed' }),
    Object.freeze({ profile: CHECK.profile, commandMode: 'denied' }),
    Object.freeze({ profile: 'transfer-seed' }),
  ]);
  const actions = Object.freeze(['unsandboxed', 'read_file', 'command', 'mcp']);
  const isUnsandboxed = (rule) => rule.startsWith('unsandboxed(');
  forAll(600, 4401, (random, index) => {
    const check = profiles[index % profiles.length];
    const randomRules = () => Object.freeze(Array.from({ length: Math.floor(random() * 7) }, () => {
      const action = actions[Math.floor(random() * actions.length)];
      return `${action}(target-${Math.floor(random() * 10)})`;
    }));
    const { allow, ask, deny } = overlay(check.profile, { deny: randomRules(), ask: randomRules() }, check).permissions;
    const keep = random();
    // WHY: Keeping all ordinary denies in some cases lets the other lists decide the verdict.
    const keepOrdinary = random() < 0.5 ? 1 : keep;
    const reported = Object.freeze(deny.filter((rule) => random() < (isUnsandboxed(rule) ? keep : keepOrdinary)));
    const global = Object.freeze({ scope: 'global', deny: reported, allow: allow ?? randomRules(), ask: ask ?? randomRules() });
    const shared = Object.freeze({ scope: 'shared', deny: randomRules(), allow: randomRules(), ask: randomRules() });
    const reportedLists = [global.deny, global.allow, global.ask, shared.deny, shared.allow, shared.ask];
    const supportsUnsandboxed = reportedLists.some((rules) => rules.some(isUnsandboxed));
    const countUnsandboxed = (rules) => rules.filter(isUnsandboxed).length;
    const reportedUnsandboxed = countUnsandboxed(reported);
    const expectedUnsandboxed = countUnsandboxed(deny);
    const missesOrdinary = reported.length - reportedUnsandboxed < deny.length - expectedUnsandboxed;
    const fails = missesOrdinary || (supportsUnsandboxed && reportedUnsandboxed < expectedUnsandboxed);
    const verdict = confirmProbe(check, Object.freeze({ ...parsePermissions(global, shared), expectedDeny: deny }), runSpec());
    assert.equal(verdict.ok, !fails, JSON.stringify({ check, deny, global, shared, problems: verdict.problems }));
  });
});

test('only seed denies must be included when the overlay omits allow and ask', () => {
  const seed = { profile: 'transfer-seed' };
  const deny = overlay(seed.profile, { deny: [] }).permissions.deny;
  const facts = { ...probe(), expectedDeny: deny, globalDeny: [...deny, 'extra'], globalAsk: ['ask'], globalAllow: ['allow'] };
  assert.equal(confirmProbe(seed, facts, {}).ok, true);
  assert.equal(confirmProbe(seed, { ...facts, globalDeny: deny.slice(1) }, {}).ok, false);
});

test('a transfer seed ignores reported global allow and ask rules even with expected lists in the facts', () => {
  const permissionProfile = 'transfer-seed';
  const { permissions: { deny } } = overlay(permissionProfile, {});
  const global = { scope: 'global', deny, allow: ['read_url(docs.example)'], ask: ['read_file(*)'] };
  const report = { ...parsePermissions(global), expectedAllow: [], expectedAsk: [] };
  const spec = runSpec({ permissionProfile });
  assert.equal(confirmProbe({}, report, spec).ok, true);
  assert.equal(confirm({}, report, init({ schemaAccepted: false }), spec).ok, true);
});
