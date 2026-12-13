// SPDX-License-Identifier: Apache-2.0
/** @file Checks the task and seed permission profiles: overlays, pinned flags, expectations and print-mode request tables. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PROFILES, overlay as dispatchOverlay } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import { reviewProfile } from '../plugins/agy/scripts/lib/agy-profiles-review.mjs';
import { SEED_FIXED_DENY, seedProfile } from '../plugins/agy/scripts/lib/agy-profiles-seed.mjs';
import {
  K4_PERMISSION_MODES,
  TASK_WRITE_INIT_TABLE,
  entryAtOrBelow,
  taskReadOnlyProfile,
  taskWriteProfile,
} from '../plugins/agy/scripts/lib/agy-profiles-task.mjs';
import { buildArgv } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { forAll, randomString } from './generators.mjs';
import { FIXTURES } from './helpers.mjs';

const USER = Object.freeze({ allow: ['command(git status)', 'read_url(github.com)'], ask: ['read_file(*)'], deny: ['read_file(/secret)', 'command(rm)'] });
const FORBIDDEN = ['--dangerously-skip-permissions', '--continue', '--agent', '--json-schema', '--add-dir', '--include-default-customizations', '--gemini-dir', '--app-data-dir'];
const REQUEST_IDS = [
  'overlay_deny_rule',
  'scope_deny_rule',
  'approval_needed',
  'approved_action',
  'agent_question',
  'subagent_question',
  'plan_review',
  'mcp_elicitation',
  'artifact_review',
  'waiting_end',
  'ask_permission_step',
  'leading_slash_command',
];

const runSpec = (overrides = {}) => ({
  jobId: 'task-1-abc',
  kind: 'task',
  cwd: '/repo',
  addDirs: [],
  turnText: 'Fix it.',
  schemaPath: null,
  resume: null,
  permissionProfile: 'task-write',
  customizationProfile: 'inherit',
  settingsPath: '/job/profile.json',
  model: null,
  effort: null,
  logPath: '/job/agy.log',
  printTimeout: '57m',
  ...overrides,
});

const fixtureInit = (name) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')).stream.find((event) => event.event === 'init').init;

test('IT3-O17 (a): the task-write overlay copies the user allow rules and adds none of its own', () => {
  assert.deepEqual(taskWriteProfile.overlay(USER), {
    agentMode: 'accept-edits',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { allow: USER.allow, ask: USER.ask, deny: USER.deny },
  });
  assert.deepEqual(taskWriteProfile.overlay({ deny: [] }).permissions, { allow: [], ask: [], deny: [] }, 'the plugin adds no rule');
  forAll(200, 31, (random) => {
    const list = () => Array.from({ length: Math.floor(random() * 5) }, () => `command(${randomString(random, 'abc *', 6)})`);
    const lists = { allow: list(), ask: list(), deny: list() };
    assert.deepEqual(taskWriteProfile.overlay(lists).permissions, lists, 'the lists pass unchanged, duplicates and order included');
  });
});

test('IT3 check Run arguments: task-write overlay and pinned flags; no forbidden flag', () => {
  const argv = buildArgv(runSpec({ effort: 'high' }));
  const modeAt = argv.indexOf('--mode');
  assert.deepEqual(argv.slice(modeAt, modeAt + 2), ['--mode', 'accept-edits']);
  assert.ok(argv.indexOf('--disable-slash-commands') < modeAt, 'the profile flags follow --disable-slash-commands');
  for (const flag of ['--settings', '--disable-slash-commands', '--print-timeout', '--log-file']) assert.ok(argv.includes(flag), flag);
  assert.deepEqual(argv.slice(argv.indexOf('--effort'), argv.indexOf('--effort') + 2), ['--effort', 'high']);
  for (const flag of [...FORBIDDEN, '--sandbox']) assert.ok(!argv.includes(flag), flag);
  assert.ok(!argv.join(' ').includes('--mode auto'));
  assert.deepEqual(taskWriteProfile.argv(runSpec()), ['--mode', 'accept-edits']);
});

test('IT3 check Terminal-sandbox option: --sandbox and the proceed-in-sandbox overlay', () => {
  const spec = runSpec({ terminalSandbox: true });
  assert.deepEqual(taskWriteProfile.argv(spec), ['--mode', 'accept-edits', '--sandbox']);
  assert.equal(taskWriteProfile.overlay(USER, spec).toolPermission, 'proceed-in-sandbox');
  assert.equal(taskWriteProfile.overlay(USER, spec).agentMode, 'accept-edits');
  assert.deepEqual(taskWriteProfile.overlay(USER, spec).permissions, { allow: USER.allow, ask: USER.ask, deny: USER.deny });
  assert.equal(taskWriteProfile.overlay(USER, runSpec()).toolPermission, 'request-review');
  assert.ok(!taskReadOnlyProfile.argv(spec).includes('--sandbox'), 'the read-only profile never passes --sandbox');
});

test('IT3-O3: under the terminal-sandbox option init proceed-in-sandbox passes without K4', () => {
  const expected = taskWriteProfile.expectations('1.5.25', { terminalSandbox: true });
  assert.equal(expected.permissionMode, 'proceed-in-sandbox');
  assert.equal(expected.terminalSandboxPermissionMode, 'proceed-in-sandbox');
  assert.ok(!expected.conflictModes.includes('proceed-in-sandbox'));
  assert.deepEqual(expected.conflictModes, ['strict', 'always-proceed']);
  assert.equal(fixtureInit('1.5.25/task-write-sandbox-sp13').permission_mode, expected.permissionMode, 'SP-13 init meets the expectation');
});

test('IT3 check Init table pin: the 1.5.20 entry equals SP-09 run B; an older entry adds a notice', () => {
  assert.equal(TASK_WRITE_INIT_TABLE['1.5.20'], fixtureInit('1.5.20/resume-softdeny-sp09b').permission_mode);
  const own = taskWriteProfile.expectations('1.5.20');
  assert.equal(own.entryVersion, '1.5.20');
  assert.equal(own.permissionMode, TASK_WRITE_INIT_TABLE['1.5.20']);
  const newer = taskWriteProfile.expectations('1.5.25');
  assert.equal(newer.entryVersion, '1.5.20', 'a version without its own entry names the older entry, which adds the notice');
  assert.equal(newer.version, '1.5.25');
  const older = taskWriteProfile.expectations('1.5.19');
  assert.deepEqual([older.entryVersion, older.permissionMode], [null, null]);
  assert.deepEqual(older.conflictModes, K4_PERMISSION_MODES);
  assert.equal(taskWriteProfile.expectations('unknown').entryVersion, null);
});

test('the entry lookup picks the newest entry at or below the version for every generated table', () => {
  forAll(300, 7, (random) => {
    const version = () => [0, 0, 0].map(() => Math.floor(random() * 4)).join('.');
    const table = Object.fromEntries(Array.from({ length: Math.floor(random() * 5) }, () => [version(), true]));
    const asked = version();
    const key = (text) => text.split('.').map(Number).reduce((total, part) => total * 10 + part, 0);
    const eligible = Object.keys(table).filter((entry) => key(entry) <= key(asked));
    const expected = eligible.length === 0 ? null : eligible.reduce((best, entry) => (key(entry) > key(best) ? entry : best));
    assert.equal(entryAtOrBelow(table, asked), expected);
  });
});

test('task expectations: no probe, no agent, the workspace root and the resumed conversation', () => {
  for (const expected of [taskWriteProfile.expectations('1.5.25'), taskReadOnlyProfile.expectations('1.5.25')]) {
    assert.equal(expected.probe, false);
    assert.equal(expected.agentAbsent, true);
    assert.equal(expected.cwdIsWorkspaceRoot, true);
    assert.equal(expected.conversationMatchesResume, true);
  }
});

test('IT4-O7 (b) task: an init that reports always-proceed still ends at K4', () => {
  assert.ok(taskWriteProfile.expectations('1.5.25').conflictModes.includes('always-proceed'));
  assert.ok(taskReadOnlyProfile.expectations('1.5.25').conflictModes.includes('always-proceed'));
  assert.deepEqual(taskReadOnlyProfile.expectations('1.5.25').conflictModes, ['strict', 'always-proceed', 'proceed-in-sandbox']);
  assert.equal(taskReadOnlyProfile.expectations('1.5.25').permissionMode, 'request-review');
  assert.equal(taskReadOnlyProfile.expectations('1.5.25').terminalSandboxPermissionMode, null);
});

test('IT3-O18 (a): task-read-only builds the review overlay with the user deny rules appended', () => {
  assert.deepEqual(taskReadOnlyProfile.overlay(USER), reviewProfile.overlay(USER));
  const built = taskReadOnlyProfile.overlay(USER);
  assert.deepEqual(built.permissions.deny.slice(-2), USER.deny);
  assert.equal(built.permissions.allow, undefined, 'the read-only overlay names no allow list');
  assert.deepEqual(taskReadOnlyProfile.argv(runSpec({ permissionProfile: 'task-read-only', effort: 'low' })), ['--effort', 'low']);
  assert.deepEqual(taskReadOnlyProfile.argv(runSpec({ permissionProfile: 'task-read-only' })), []);
  const table = taskReadOnlyProfile.requestTable();
  assert.equal(table.rows.find((row) => row.request === 'ask_permission_step').failureClass, 'unclassified_tool');
});

test('IT6 check Seed profile: seven fixed denies with the user deny rules; no --mode flag', () => {
  const built = seedProfile.overlay({ deny: ['read_url(evil.example)', 'command(*)'] });
  assert.deepEqual(built, {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { deny: [...SEED_FIXED_DENY, 'read_url(evil.example)'] },
  });
  assert.equal(SEED_FIXED_DENY.length, 7);
  assert.ok(SEED_FIXED_DENY.includes('unsandboxed(*)'));
  const argv = buildArgv(runSpec({ kind: 'seed', permissionProfile: 'transfer-seed', printTimeout: '3m', effort: 'high', model: null }));
  assert.ok(argv.includes('--disable-slash-commands'));
  for (const flag of [...FORBIDDEN, '--mode', '--sandbox', '--model', '--conversation']) assert.ok(!argv.includes(flag), flag);
  assert.deepEqual(seedProfile.argv(runSpec({ effort: 'high', terminalSandbox: true })), [], 'the seed pins no flag, the requested effort included');
  const expected = seedProfile.expectations('1.5.25');
  assert.deepEqual(expected.probe.fixedDenyRules, [...SEED_FIXED_DENY]);
  assert.deepEqual(expected.probe.envelope, { status: 'success', numTurns: 0, conversationId: '' });
  assert.equal(expected.permissionMode, 'request-review');
  assert.deepEqual(expected.conflictModes, ['strict']);
  assert.deepEqual(expected.acceptedModes, ['always-proceed', 'proceed-in-sandbox']);
  assert.equal(expected.cwdIsRepositoryRoot, true);
  assert.equal(expected.schemaAbsent, true);
});

test('every profile part answers its four operations through the dispatcher', () => {
  for (const name of ['task-write', 'task-read-only', 'transfer-seed']) {
    const part = PROFILES[name];
    assert.equal(part.name, name);
    assert.deepEqual(dispatchOverlay(name, USER), part.overlay(USER));
    assert.equal(typeof part.expectations('1.5.25'), 'object');
  }
});

test('IT4 check Print-mode requests (tables): each profile answers no request and records how each ends', () => {
  for (const part of [taskWriteProfile, taskReadOnlyProfile, seedProfile]) {
    const table = part.requestTable();
    assert.equal(table.transport, 'print');
    assert.equal(table.profile, part.name);
    assert.deepEqual(table.rows.map((row) => row.request), REQUEST_IDS);
    const byId = Object.fromEntries(table.rows.map((row) => [row.request, row]));
    assert.equal(byId.overlay_deny_rule.denialKind, 'deny_rule');
    assert.equal(byId.approval_needed.denialKind, 'approval_unavailable');
    assert.deepEqual([byId.waiting_end.failureClass, byId.waiting_end.resultLine], ['incomplete_run', 'agy ended while waiting on input.']);
    assert.equal(byId.leading_slash_command.agyAction, 'as_text');
    assert.equal(byId.plan_review.agyAction, 'none');
    for (const row of table.rows) assert.ok(['deny_rule', 'approval_unavailable', null].includes(row.denialKind));
  }
  assert.equal(taskWriteProfile.requestTable().rows.find((row) => row.request === 'approval_needed').conflict, 'K8');
  assert.equal(seedProfile.requestTable().rows.find((row) => row.request === 'approval_needed').conflict, null, 'the seed allows no action');
  assert.equal(taskWriteProfile.requestTable().rows.find((row) => row.request === 'ask_permission_step').failureClass, null);
});
