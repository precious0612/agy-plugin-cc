// SPDX-License-Identifier: Apache-2.0
/** @file Checks the effective permission reports and overlays of read-only jobs. */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { commandRuleLabel } from '../plugins/agy/scripts/lib/agy-command-mode.mjs';
import { toProbeFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { inventory } from '../plugins/agy/scripts/lib/agy-inventory.mjs';
import { confirmProbe } from '../plugins/agy/scripts/lib/agy-profiles-confirm.mjs';
import { overlay } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import { buildArgv, settingsOverlay } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { probeCwd } from '../plugins/agy/scripts/lib/backend-print-probe.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { applyProbeRules, projectPermissionsPresent } from '../plugins/agy/scripts/lib/preflight.mjs';
import { renderNotice } from '../plugins/agy/scripts/lib/render-notice.mjs';
import { resultPayload } from '../plugins/agy/scripts/lib/render-result.mjs';
import { preflightJobFacts } from '../plugins/agy/scripts/lib/worker.mjs';
import { forAll, randomString } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';

const userLists = { allow: ['read_url(example.invalid)'], ask: ['read_file(ask)'], deny: ['read_file(deny)'] };
const selected = {
  commandMode: 'sandboxed', commandModeReason: null, userLists,
  record: { parts: [], readErrors: [] },
};
const spec = { permissionProfile: 'review-read-only', cwd: '/work/project/subfolder' };
const report = (...permissions) => toProbeFacts(JSON.stringify({
  status: 'SUCCESS', num_turns: 0, command: { data: { permissions } },
}));
const judge = (probe, checked = selected, runSpec = spec) => applyProbeRules(checked, runSpec, probe);

test('stored literal and pattern grants become exact denies for both read-only profiles', () => {
  forAll(100, 3265, (random) => {
    const rules = ['git', 'regex:^git', 'echo', 'regex:^echo'].map((prefix) =>
      ' command(' + prefix + ' "' + randomString(random, 'ab "()\\', 30) + '" \\suffix) ',
    );
    const probe = report(
      { scope: 'shared', allow: [...rules.slice(0, 2), rules[0], 'read_file(example.txt)'] },
      { scope: 'project', allow: rules.slice(2) },
    );
    for (const permissionProfile of ['review-read-only', 'task-read-only']) {
      const runSpec = { ...spec, permissionProfile };
      const checked = judge(probe, selected, runSpec);
      const ordinary = overlay(permissionProfile, userLists, selected);
      assert.deepEqual(overlay(permissionProfile, userLists, checked), {
        ...ordinary,
        permissions: { ...ordinary.permissions, deny: [...ordinary.permissions.deny, ...rules] },
      });
    }
  });
});

for (const command of ['uv', 'echo']) {
  test(`a stored ${command} grant leaves the other sandboxed commands available`, () => {
    const rule = `command(${command})`;
    const checked = judge(report({ scope: 'shared', allow: [rule] }));
    const rules = overlay(spec.permissionProfile, userLists, checked).permissions;
    assert.equal(checked.commandMode, 'sandboxed');
    assert.ok(rules.deny.includes(rule));
    assert.ok(!rules.deny.includes('command(*)'));
    assert.ok(!rules.deny.includes(`command(${command === 'uv' ? 'echo' : 'uv'})`));
  });
}

for (const rule of ['command(*)', 'command( * )', 'COMMAND(uv)']) {
  test(`the probe turns commands off for ${rule}`, () => {
    const checked = judge(report({ scope: 'shared', allow: [rule] }));
    assert.equal(checked.commandMode, 'denied');
    assert.ok(overlay(spec.permissionProfile, userLists, checked).permissions.deny.includes('command(*)'));
  });
}

test('the probe keeps the scope of an empty project permission entry', () => {
  const probe = report({ scope: 'global' }, { scope: 'project' });
  assert.deepEqual(probe.rules, []);
  assert.deepEqual(probe.scopes, ['global', 'project']);
  const withProjects = { ...selected, record: { parts: [{ part: 'grants', counts: { projectFiles: 1 } }], readErrors: [] } };
  assert.equal(judge(probe, withProjects).commandMode, 'sandboxed');
  assert.equal(judge(report({ scope: 'global' }), withProjects).commandMode, 'denied');
});

const command = 'command(uv)';
const literal = { scope: 'shared', allow: [command] };
const project = { scope: 'project' };
const withProjects = { ...selected, record: { parts: [{ part: 'grants', counts: { projectFiles: 1 } }], readErrors: [] } };
const ordinary = overlay(spec.permissionProfile, userLists, selected).permissions;
const global = { scope: 'global', ...ordinary, deny: [...ordinary.deny, command] };
const selective = judge(report(global, project, literal), withProjects);
const globalWithoutCommand = { ...global, deny: ordinary.deny };

const withSharedConfig = (t, config) => {
  const home = makeTempDir(t);
  const workspace = join(home, 'workspace');
  const path = join(home, '.gemini', 'config', 'config.json');
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(workspace);
  writeFileSync(path, typeof config === 'string' ? config : JSON.stringify(config));
  return { ...selected, record: inventory('review', home, workspace).record };
};

for (const [name, config] of [
  ['a stored command allow', { permissions: { allow: ['  CoMmAnD(uv) '] } }],
  ['a stored global permission grant', { userSettings: { globalPermissionGrants: { allow: ['command (echo)'] } } }],
  ['a shared config that cannot be parsed', '{'],
]) {
  test(`${name} turns commands off when the probe omits shared permissions`, (t) => {
    const saved = withSharedConfig(t, config);
    const probe = report(globalWithoutCommand);
    const checked = judge(probe, saved);
    assert.equal(checked.commandMode, 'denied');
    assert.ok(overlay(spec.permissionProfile, userLists, checked).permissions.deny.includes('command(*)'));
    const { notices } = classifyJob({
      kind: 'review', request: { profile: 'review-read-only' }, jobFacts: preflightJobFacts(checked, probe), expectation: { schema: null },
    });
    assert.ok(notices.map((notice) => renderNotice(notice, 'review')).includes(
      'Commands stay off in this read-only job because the permission check did not show the shared permissions of agy.',
    ));
    const emptyShared = report(globalWithoutCommand, { scope: 'shared', allow: [], deny: [], ask: [] });
    assert.equal(judge(emptyShared, saved), saved);
    assert.equal(probeCwd({ ...spec, ...saved, projectPermissions: projectPermissionsPresent(saved.record) }, '/state/job/probe'), '/state/job/probe');
  });
}

test('a shared URL allow and command asks or denies do not require a shared permission report', (t) => {
  const saved = withSharedConfig(t, { permissions: {
    allow: ['read_url(example.invalid)'], ask: ['command(uv)'], deny: ['command(echo)'],
  } });
  assert.equal(judge(report(globalWithoutCommand), saved), saved);
});

test('shared and project command denies and asks do not trigger a selective probe or count as grants', () => {
  const probe = report(
    globalWithoutCommand,
    { scope: 'shared', deny: ['command(uv)'], ask: ['command(echo)'] },
    { scope: 'project', deny: ['command(git)'], ask: ['command(node)'] },
  );
  const checked = judge(probe, withProjects);
  assert.equal(checked, withProjects, 'the worker keeps the original plan');
  assert.equal(checked.extraCommandDeny, undefined);
  assert.equal(preflightJobFacts(checked, probe, checked.extraCommandDeny).blockedCommands, undefined);
});

test('the selective probe keeps its overlay when the reported grants are covered', () => {
  assert.equal(judge(report(global, project, literal), selective), selective);
  assert.equal(judge(report(global, project), selective), selective);
});

for (const [reason, entries] of [
  ['stored_command_deny_missing', [globalWithoutCommand, project, literal]],
  ['stored_command_new', [global, project, { ...literal, allow: [command, 'command(echo)'] }]],
  ['stored_command_unclear', [global, project, { ...literal, allow: [command, 'command (uv)'] }]],
  ['read_url_rule', [global, project, { ...literal, deny: ['read_url(example.invalid)'] }]],
  ['project_permissions_missing', [global, literal]],
  ['stored_command_wildcard', [globalWithoutCommand, { ...literal, allow: ['COMMAND(uv)', 'command( * )'], ask: ['read_url(*)'] }]],
  ['stored_command_unclear', [globalWithoutCommand, { ...literal, allow: ['COMMAND(uv)'], ask: ['read_url(*)'] }]],
  ['read_url_rule', [globalWithoutCommand, { ...literal, deny: ['read_url(*)'] }]],
  ['project_permissions_missing', [globalWithoutCommand, literal]],
  ['stored_command_deny_missing', [globalWithoutCommand, project, { ...literal, allow: ['command(echo)'] }]],
]) {
  test('the selective probe switches off commands for ' + reason + ' with ' + entries.length + ' scopes', () => {
    const checked = judge(report(...entries), selective);
    assert.equal(checked.commandMode, 'denied');
    assert.equal(checked.commandModeReason, reason);
    assert.deepEqual(checked.extraCommandDeny, []);
    assert.deepEqual(overlay(spec.permissionProfile, userLists, checked), overlay(spec.permissionProfile, userLists, { commandMode: 'denied' }));
  });
}

test('the ordinary checks fail before missing selective denies are judged', () => {
  const check = { profile: spec.permissionProfile, commandMode: 'sandboxed' };
  const expected = { ordinaryDeny: ordinary.deny, expectedDeny: global.deny, expectedAllow: ordinary.allow };
  for (const deny of [global.deny, ordinary.deny]) {
    const facts = report({ ...global, deny: deny.filter((rule) => rule !== 'write_file(*)') }, project, literal);
    const confirmed = confirmProbe(check, { ...facts, ...expected }, spec);
    assert.equal(confirmed.ok, false);
    assert.deepEqual(confirmed.problems.map(({ fact, expected }) => [fact, expected]), [['probe.global_deny', ['write_file(*)']]]);
  }
  const asked = confirmProbe(check, {
    ...report({ ...globalWithoutCommand, ask: ['read_url(private.example)'] }, project, literal), ...expected,
  }, spec);
  assert.equal(asked.ok, false);
  assert.deepEqual(asked.problems.map(({ fact }) => fact), ['probe.global_ask']);
  const extraOnly = confirmProbe(check, { ...report(globalWithoutCommand, project, literal), ...expected }, spec);
  assert.equal(extraOnly.ok, true);
  const userDeny = { ...expected, ordinaryDeny: [...ordinary.deny, command] };
  const both = confirmProbe(check, { ...report(globalWithoutCommand, project, literal), ...userDeny }, spec);
  assert.equal(both.ok, false);
  assert.deepEqual(both.problems.map(({ expected }) => expected), [[command]]);
});

test('only sandboxed read-only probes use the run folder when project permissions may be present', () => {
  const empty = '/state/job/probe';
  const records = [
    [withProjects.record, true],
    [selected.record, false],
    [{ ...selected.record, parts: [{ part: 'grants', counts: { projectFiles: 0, sharedAllow: 1 } }] }, false],
    ...['unreadable', 'link not followed', 'not a regular file'].map((reason) => [
      { parts: [], readErrors: [{ fileLabel: '~/.gemini/config/projects', reason }] }, true,
    ]),
  ];
  for (const [record, present] of records) {
    const projectPermissions = projectPermissionsPresent(record);
    assert.equal(projectPermissions, present);
    for (const fields of [spec, { ...spec, permissionProfile: 'task-read-only' }]) {
      const probe = { ...fields, projectPermissions, commandMode: 'sandboxed' };
      assert.equal(probeCwd(probe, empty), present ? fields.cwd : empty);
      assert.equal(probeCwd({ ...probe, extraCommandDeny: [command] }, empty), present ? fields.cwd : empty);
      assert.equal(probeCwd({ ...probe, commandMode: 'denied' }, empty), empty);
      assert.equal(judge(report(global), { ...selected, record }, fields).commandMode, present ? 'denied' : 'sandboxed');
      assert.equal(judge(report(global, project), { ...selected, record }, fields).commandMode, 'sandboxed');
    }
    assert.equal(probeCwd({ ...spec, permissionProfile: 'transfer-seed', projectPermissions }, empty), empty);
  }
});

test('the write rescue and seed continue to use their usual flags and settings beside project grants', () => {
  const options = { cwd: spec.cwd, addDirs: [], settingsPath: '/state/job/profile.json', printTimeout: '5m', logPath: '/state/job/agy.log', userLists };
  const standard = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  const end = ['--print-timeout', options.printTimeout, '--log-file', options.logPath];
  const write = { ...options, kind: 'task', permissionProfile: 'task-write', projectPermissions: true };
  const seed = { ...options, kind: 'seed', permissionProfile: 'transfer-seed', projectPermissions: true };
  assert.deepEqual(buildArgv(write), [...standard, '--disable-slash-commands', '--mode', 'accept-edits', ...end]);
  assert.equal(settingsOverlay(write, {}), null);
  assert.deepEqual(buildArgv(seed), [...standard, '--settings', options.settingsPath, '--disable-slash-commands', ...end]);
  assert.deepEqual(settingsOverlay(seed, {}), {
    agentMode: '', toolPermission: 'request-review', allowNonWorkspaceAccess: false,
    permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)', ...userLists.deny] },
  });
});

const labelled = [
  ['uv', 'uv'], ['git status', 'git'], ['/usr/local/bin/uv', 'uv'], ['/opt/private dir/bin/uv', 'other'],
  ['"/private/bin/uv"', 'other'], ['PRIVATE=value uv', 'other'], ['PRIVATE=/private/bin/uv', 'other'],
  ['-option', 'other'], [' regex:^private (pattern)', 'pattern'], ['git-lfs status', 'git-lfs'],
  ['C:\\tools\\c++', 'c++'], ['.\\tools\\uv', 'uv'],
];

test('job facts and permission notices use only command labels and counts', () => {
  const rules = labelled.map(([target]) => 'command(' + target + ')');
  const labels = labelled.map(([, label]) => label);
  assert.deepEqual(rules.map(commandRuleLabel), labels);
  const probe = report({ scope: 'shared', allow: rules });
  const checked = judge(probe);
  const jobFacts = preflightJobFacts(checked, probe, rules);
  assert.deepEqual(jobFacts.blockedCommands, { count: rules.length, labels });
  assert.equal(preflightJobFacts(checked, probe).blockedCommands, undefined);
  const runFacts = { exit: { code: 0, signal: null }, denials: [], toolSteps: [] };
  for (const kind of ['review', 'gate', 'task']) {
    const request = { profile: kind === 'task' ? 'task-read-only' : 'review-read-only' };
    const classify = (facts, jobFacts) => classifyJob({ kind, request, runFacts: facts, jobFacts, expectation: { schema: null } });
    const { notices, outcome } = classify(runFacts, jobFacts);
    const notice = notices.find(({ id }) => id === 'stored_commands_blocked');
    assert.deepEqual(notice?.params, jobFacts.blockedCommands);
    const rendered = renderNotice(notice, kind);
    assert.equal(rendered, 'agy has 12 stored permissions that let commands run outside its sandbox: uv, git, other, pattern, git-lfs, c++. This read-only job blocked these commands, inside the sandbox too.');
    const printed = resultPayload({}, { result: { outcome, notices, facts: runFacts } });
    for (const [target, label] of labelled.filter(([target, label]) => target !== label)) {
      assert.ok(!JSON.stringify({ jobFacts, notice, rendered, printed }).includes(target), target);
    }
    assert.ok(!classify(null, jobFacts).notices.some(({ id }) => id === 'stored_commands_blocked'));
    assert.ok(!classify(runFacts, preflightJobFacts(checked, probe)).notices.some(({ id }) => id === 'stored_commands_blocked'));
  }
});

test('the blocked command notice uses the singular form for one permission', () => {
  const notice = { id: 'stored_commands_blocked', params: { count: 1, labels: ['uv'] } };
  assert.equal(renderNotice(notice, 'review'), 'agy has 1 stored permission that lets a command run outside its sandbox: uv. This read-only job blocked that command, inside the sandbox too.');
});

test('the blocked command notice lists repeated labels once in first-seen order', () => {
  const notice = { id: 'stored_commands_blocked', params: { count: 5, labels: ['git', 'pattern', 'echo', 'pattern', 'uv'] } };
  assert.equal(renderNotice(notice, 'review'), 'agy has 5 stored permissions that let commands run outside its sandbox: git, pattern, echo, uv. This read-only job blocked these commands, inside the sandbox too.');
});

test('the blocked command notice counts only distinct labels beyond the first ten', () => {
  const labels = ['git', 'uv', '/private/bin/uv', 'echo', 'git', 'node', 'jq', 'rg', 'ls', 'cat', 'awk', 'sed', 'sort', 'uniq', 'uniq'];
  const notice = { id: 'stored_commands_blocked', params: { count: labels.length, labels } };
  assert.equal(renderNotice(notice, 'review'), 'agy has 15 stored permissions that let commands run outside its sandbox: git, uv, other, echo, node, jq, rg, ls, cat, awk, and 3 more. This read-only job blocked these commands, inside the sandbox too.');
});
