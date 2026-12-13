// SPDX-License-Identifier: Apache-2.0
/** @file Checks the readiness checks R1 to R21, the placement rules and the launch gate on fact fixtures. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GUIDANCE_IDS, INSTALL_COMMANDS, guidance } from '../plugins/agy/scripts/lib/guidance.mjs';
import { CHECK_IDS, LAUNCH_SUBCOMMANDS, evaluate, exclusionEntry, launchGate, placement, report, retryParams } from '../plugins/agy/scripts/lib/readiness.mjs';
import { forAll } from './generators.mjs';

const DATA = '/home/u/.claude/plugins/data/agy-inline';
const values = (scope, ...items) => items.map((value) => ({ scope, value }));
const SETTINGS = {
  configDir: '/home/u/.claude',
  userFile: '/home/u/.claude/settings.json',
  sources: [],
  unreadableSources: ['--settings on the command line', 'MDM or registry policies', 'server-managed settings'],
  sandboxEnabled: [],
  failIfUnavailable: [],
  allowUnsandboxedCommands: [],
  excludedCommands: [],
  allowLocalBinding: [],
  allowWrite: [],
  additionalDirectories: [],
  editAllowPaths: [],
  policies: {},
};
const INSTALLATION = {
  version: '1.5.25',
  channel: 'native',
  realPath: '/home/u/.local/bin/agy',
  helpFlags: { inputFormat: true, outputFormat: true },
  acpProtocolVersion: 1,
  window: { version: '1.5.25', state: 'recorded', minimum: '1.5.25', entry: '1.5.25', exact: true },
};
const SELECTED = [{ path: '/home/u/.local/bin/agy', realPath: '/home/u/.local/bin/agy', source: 'default', verdict: 'selected', reason: null, version: '1.5.25', candidate: {} }];

const facts = (overrides = {}) => ({
  platform: 'darwin',
  nodeVersion: '22.12.0',
  now: '2026-12-09T12:00:00.000Z',
  delegated: false,
  signals: { sandboxRuntime: false, srtSshProxyCommand: false, sandboxProxyLogin: false },
  rootProbe: { ok: true, code: null },
  bindProbe: { ok: true, code: null },
  hookLaunch: false,
  settings: SETTINGS,
  envPolicies: { subprocessEnvScrub: false, disableBackgroundTasks: false },
  dataFolder: DATA,
  stateRoot: `${DATA}/state`,
  folders: { workingFolder: { path: '/work/repo', realPath: '/work/repo' }, tmpdir: { path: '/tmp', realPath: '/private/tmp' }, realPaths: {} },
  launcher: { registered: true, roots: [{ root: '/home/u/.claude/plugins/cache/m/agy/0.1.0' }] },
  installation: INSTALLATION,
  candidates: SELECTED,
  git: { gitVersion: '2.50.1', protections: { applied: [], missing: [] } },
  conflicts: [],
  inheritance: null,
  billingRoute: 'plan quota',
  signIn: { state: 'signed_in', source: 'probe', at: '2026-12-09T12:00:00.000Z', unverified: true },
  usage: null,
  sessionStarted: true,
  workspaceTrusted: true,
  workspace: { root: '/work/repo', key: 'repo-0', gitRoot: true, containsStateRoot: false },
  hostVersion: { version: '2.1.334', reason: null },
  updaterLockAgeMs: null,
  rootAcl: null,
  dataFolderGrants: [],
  defaults: null,
  probeDurations: [],
  recentStops: [],
  dataSection: null,
  ...overrides,
});

const stateOf = (id, overrides) => evaluate(id, facts(overrides)).state;
const enabled = (scope = 'user') => ({ ...SETTINGS, sandboxEnabled: values(scope, true) });

test('R1: Node.js meets the floor 22; the entry guard decides it and the report shows it passed', () => {
  assert.equal(stateOf('R1'), 'pass');
  assert.deepEqual(CHECK_IDS, Array.from({ length: 21 }, (_, at) => `R${at + 1}`));
});

test('R2: a call inside the Claude Code sandbox stops before agy starts or the state root is written', () => {
  assert.equal(stateOf('R2', { signals: { sandboxRuntime: true, srtSshProxyCommand: false, sandboxProxyLogin: false } }), 'fail');
  assert.equal(report(facts({ signals: { sandboxRuntime: true } })).ready, false);
});

test('R3: the placement outside the sandbox sets the disclosure and never blocks', () => {
  const result = evaluate('R3', facts({ settings: enabled() }));
  assert.deepEqual([result.state, result.blocks, result.guidance], ['pass', 'never', 'placement.unconfirmed']);
});

test('R4: an unwritable state root blocks every state write with the sandbox_retry guidance', () => {
  const result = evaluate('R4', facts({ rootProbe: { ok: false, code: 'EPERM' } }));
  assert.deepEqual([result.state, result.blocks, result.guidance], ['fail', 'state_writes', 'sandbox_retry.root_denied']);
});

test('R5: no resolved agy CLI blocks launches and names the install commands', () => {
  const built = report(facts({ candidates: [], installation: null }));
  assert.equal(built.ready, false);
  for (const command of INSTALL_COMMANDS) assert.ok(built.nextSteps.join('\n').includes(command), command);
  const ide = evaluate('R5', facts({ candidates: [{ path: '/Applications/Antigravity.app/bin/agy', verdict: 'skipped', reason: 'ide_folder' }] }));
  assert.equal(ide.guidance, 'capability_missing.ide_launcher_only');
});

test('R6: agy below 1.5.25 warns, blocks nothing and names the update command of the channel', () => {
  const old = (channel) => ({ ...INSTALLATION, channel, version: '1.5.24', window: { version: '1.5.24', state: 'below_minimum', minimum: '1.5.25', entry: '1.5.20', exact: false } });
  for (const [channel, command] of [['native', /agy update/], ['homebrew', /brew upgrade --cask antigravity-cli/]]) {
    const result = evaluate('R6', facts({ installation: old(channel) }));
    assert.deepEqual([result.state, result.blocks], ['warn', 'never'], channel);
    assert.match(guidance(result.guidance, result.params).text, command, channel);
  }
});

test('R7: git protections: each missing protection is named; git never blocks', () => {
  const result = evaluate('R7', facts({ git: { gitVersion: '2.35.5', protections: { applied: [], missing: ['fsmonitor-off', 'attr-source'] } } }));
  assert.deepEqual([result.state, result.blocks], ['warn', 'never']);
  assert.match(guidance(result.guidance, result.params).text, /fsmonitor-off, attr-source/);
});

const conflictFact = (id, extra = {}) => ({ id, part: 'settings', scope: 'user', fileLabel: '~/.gemini/antigravity-cli/settings.json', confidence: 'exact', detection: 'preflight', failureClass: null, value: null, missingKey: null, symptom: null, ...extra });

test('R8: an unreadable agy CLI settings file blocks reviews and tasks and names the file', () => {
  const result = evaluate('R8', facts({ conflicts: [conflictFact('K3')] }));
  assert.deepEqual([result.state, result.blocks], ['fail', 'reviews_tasks']);
  assert.match(guidance(result.guidance, result.params).text, /antigravity-cli\/settings\.json/);
});

test('R9: a saved toolPermission strict blocks every job and names the setting', () => {
  const result = evaluate('R9', facts({ conflicts: [conflictFact('K1', { value: 'strict' })] }));
  assert.deepEqual([result.state, result.blocks], ['fail', 'jobs']);
  assert.match(guidance(result.guidance, result.params).text, /toolPermission strict/);
});

test('R10: the API-key route without GEMINI_API_KEY blocks jobs with auth_required naming the key', () => {
  const scrubbed = facts({ conflicts: [conflictFact('K2', { missingKey: 'GEMINI_API_KEY' })], envPolicies: { subprocessEnvScrub: true } });
  const result = evaluate('R10', scrubbed);
  assert.deepEqual([result.state, result.guidance], ['fail', 'auth_required.api_key']);
  assert.match(guidance(result.guidance, result.params).text, /GEMINI_API_KEY.*CLAUDE_CODE_SUBPROCESS_ENV_SCRUB/s);
});

test('R11: a signed-out sign-in probe makes ready false; an unknown sign-in never blocks', () => {
  assert.equal(report(facts({ signIn: { state: 'signed_out', source: 'probe', at: null, unverified: false } })).ready, false);
  const unknown = report(facts({ signIn: { state: 'unknown', source: 'probe', at: null, unverified: true } }));
  assert.equal(unknown.ready, true);
  assert.equal(unknown.checks.find((entry) => entry.id === 'R11').state, 'unknown');
});

test('R12: no start record of the session blocks the review-gate toggle and names the causes', () => {
  const built = report(facts({ sessionStarted: false }));
  assert.equal(built.ready, true, 'the gate toggle alone leaves ready true');
  assert.match(built.nextSteps.join('\n'), /allowManagedHooksOnly or disableAllHooks, a missing Node\.js at session start/);
});

test('R13: help output without the print-mode flags adds a notice only', () => {
  const result = evaluate('R13', facts({ installation: { ...INSTALLATION, helpFlags: { inputFormat: false, outputFormat: true } } }));
  assert.deepEqual([result.state, result.blocks], ['warn', 'never']);
});

test('R14: ACP initialize without protocol version 1 affects only the transport choice', () => {
  const result = evaluate('R14', facts({ installation: { ...INSTALLATION, acpProtocolVersion: null } }));
  assert.deepEqual([result.state, result.blocks], ['warn', 'never']);
});

test('R15: workspace trust shows with its effects; the plugin never edits trust', () => {
  const result = evaluate('R15', facts({ workspaceTrusted: false }));
  assert.deepEqual([result.state, result.blocks], ['warn', 'never']);
  assert.match(guidance(result.guidance).text, /never edits trust/);
});

test('R16: a host version below 2.1.323 adds an update warning; an unknown one shows its reason', () => {
  assert.equal(stateOf('R16', { hostVersion: { version: '2.1.322', reason: null } }), 'warn');
  assert.equal(stateOf('R16', { hostVersion: { version: '2.1.323', reason: null } }), 'pass');
  const unknown = evaluate('R16', facts({ hostVersion: { version: null, reason: 'no start record' } }));
  assert.match(guidance(unknown.guidance, unknown.params).text, /no start record/);
});

test('R17: a Node.js line past its end of life is marked and never refused', () => {
  const late = facts({ nodeVersion: '22.12.0', now: '2027-05-01T00:00:00.000Z' });
  assert.equal(evaluate('R17', late).state, 'warn');
  assert.equal(report(late).ready, true);
  assert.equal(stateOf('R17', { nodeVersion: '24.1.0' }), 'pass');
});

test('R18: the updater lock age warns; an agy newer than every recording gets no version notice', () => {
  const lock = evaluate('R18', facts({ updaterLockAgeMs: 30 * 60_000 }));
  assert.equal(lock.state, 'warn');
  assert.match(guidance(lock.guidance, lock.params).text, /30 min old.*never deletes it/);
  const newer = { ...INSTALLATION, window: { version: '1.5.26', state: 'newer_than_recorded', minimum: '1.5.25', entry: '1.5.25', exact: false } };
  assert.equal(stateOf('R18', { installation: newer }), 'pass');
});

test('R19: a Windows state root with a foreign write entry makes ready false and names it', () => {
  const built = report(facts({ platform: 'win32', rootAcl: { ok: false, entries: ['S-1-5-11'] } }));
  assert.equal(built.ready, false);
  assert.match(built.nextSteps.join('\n'), /S-1-5-11/);
  assert.equal(stateOf('R19', { platform: 'darwin', rootAcl: null }), 'pass');
});

test('R20: an unregistered plugin root asks for a new session or setup outside the sandbox', () => {
  const result = evaluate('R20', facts({ launcher: { registered: false, roots: [] } }));
  assert.deepEqual([result.state, result.blocks], ['warn', 'never']);
  assert.match(guidance(result.guidance).text, /new session, or run \/agy:setup outside the sandbox/);
});

test('S2: a launch with SANDBOX_RUNTIME=1 stops with sandbox_retry and creates no job', () => {
  const verdict = launchGate('review', facts({ signals: { sandboxRuntime: true } }));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.error.type, 'sandbox_retry');
  assert.match(verdict.error.message, /^sandbox_retry: this call ran inside the Claude Code sandbox/);
  assert.ok(verdict.error.message.includes(exclusionEntry(DATA).replaceAll('"', '\\"')), 'the retry output carries the optional entry');
});

test('S3: sandbox enabled and no covering entry: the job records the unconfirmed placement', () => {
  const verdict = launchGate('review', facts({ settings: enabled() }));
  assert.deepEqual([verdict.ok, verdict.placement.kind, verdict.placement.disclosure], [true, 'unconfirmed', 'placement.unconfirmed']);
});

test('S4: a denied bind without a readable sandbox source stops with sandbox_retry and two causes', () => {
  const verdict = launchGate('task', facts({ bindProbe: { ok: false, code: 'EPERM' } }));
  assert.equal(verdict.placement.kind, 'bind_denied');
  assert.match(verdict.error.message, /a sandbox that a source the plugin cannot read enables, or another sandbox\./);
  assert.match(verdict.error.message, /the remaining cause is another sandbox/);
});

test('IT5 Sandbox detection: name signals and probes yield in_sandbox, root_denied or bind_denied', () => {
  for (const signals of [{ sandboxRuntime: true }, { srtSshProxyCommand: true }, { sandboxProxyLogin: true }]) assert.equal(placement(facts({ signals })).kind, 'in_sandbox');
  assert.equal(placement(facts({ rootProbe: { ok: false, code: 'EPERM' }, settings: enabled() })).kind, 'in_sandbox');
  assert.equal(placement(facts({ rootProbe: { ok: false, code: 'EPERM' } })).kind, 'root_denied');
  assert.equal(placement(facts({ bindProbe: { ok: false, code: 'EACCES' } })).kind, 'bind_denied');
});

test('IT5 Placement: excluded, unconfirmed, no_sandbox and hook with their recorded disclosures', () => {
  const entry = exclusionEntry(DATA);
  assert.equal(placement(facts({ settings: { ...enabled(), excludedCommands: values('user', entry) } })).kind, 'excluded');
  assert.equal(placement(facts({ settings: { ...enabled(), excludedCommands: values('project', entry) } })).kind, 'unconfirmed');
  assert.equal(placement(facts({ platform: 'win32', signals: { sandboxRuntime: true } })).kind, 'no_sandbox');
  const unread = placement(facts());
  assert.deepEqual([unread.kind, unread.unreadableSources.length], ['no_sandbox', 3]);
  assert.equal(placement(facts({ hookLaunch: true, settings: enabled() })).kind, 'hook');
  assert.equal(placement(facts({ hookLaunch: true, signals: { sandboxRuntime: true } })).kind, 'in_sandbox');
  const local = placement(facts({ settings: { ...enabled('user'), sandboxEnabled: [...values('user', true), ...values('local', false)] } }));
  assert.equal(local.kind, 'no_sandbox', 'the local file overrides the user file');
});

test('IT5 Placement: within the managed scope a later drop-in value overrides managed-settings.json', () => {
  const managed = (...items) => ({ ...SETTINGS, sandboxEnabled: values('managed', ...items) });
  const denied = { bindProbe: { ok: false, code: 'EPERM' } };
  assert.deepEqual([placement(facts({ settings: managed(false, true) })).kind, placement(facts({ settings: managed(false, true), ...denied })).kind], ['unconfirmed', 'in_sandbox']);
  assert.deepEqual([placement(facts({ settings: managed(true, false) })).kind, placement(facts({ settings: managed(true, false), ...denied })).kind], ['no_sandbox', 'bind_denied']);
  const scoped = { ...SETTINGS, sandboxEnabled: [...values('local', false), ...values('managed', false, true)] };
  assert.equal(placement(facts({ settings: scoped })).kind, 'unconfirmed', 'the managed scope still precedes the local file');
});

test('IT5 Sandbox stops: setup and every writing subcommand end with sandbox_retry and 0 jobs', () => {
  const stops = { in_sandbox: { signals: { sandboxRuntime: true } }, root_denied: { rootProbe: { ok: false, code: 'EROFS' } }, bind_denied: { bindProbe: { ok: false, code: 'EPERM' } } };
  for (const [kind, overrides] of Object.entries(stops)) {
    for (const subcommand of ['setup', ...LAUNCH_SUBCOMMANDS, 'cancel', 'reap']) {
      const verdict = launchGate(subcommand, facts(overrides));
      assert.deepEqual([verdict.ok, verdict.error.type, verdict.error.reason], [false, 'sandbox_retry', kind], `${kind} ${subcommand}`);
      assert.equal(verdict.error.message.includes('The retry runs agy outside'), !['cancel', 'task-ticket', 'reap'].includes(subcommand), subcommand);
    }
  }
  assert.match(launchGate('setup', facts(stops.root_denied)).error.message, /refused a write.*folder permissions\..*\/agy:setup always takes this retry/s);
  assert.match(launchGate('review', facts(stops.root_denied)).error.message, /remaining causes are another sandbox or folder permissions/);
});

test('IT5 One set of checks: report and launchGate agree on R2 to R6 for every launch subcommand', () => {
  forAll(400, 5, (random) => {
    const pick = (options) => options[Math.floor(random() * options.length)];
    const sample = facts({
      signals: { sandboxRuntime: random() < 0.2, srtSshProxyCommand: false, sandboxProxyLogin: random() < 0.1 },
      rootProbe: pick([{ ok: true, code: null }, { ok: false, code: 'EPERM' }]),
      bindProbe: pick([{ ok: true, code: null }, { ok: false, code: 'EPERM' }]),
      settings: pick([SETTINGS, enabled()]),
      candidates: pick([SELECTED, []]),
      installation: pick([INSTALLATION, null, { ...INSTALLATION, window: { ...INSTALLATION.window, state: 'below_minimum', version: '1.5.24' } }]),
    });
    const built = report(sample);
    const blocking = built.checks.filter((entry) => ['R2', 'R4', 'R5', 'R6'].includes(entry.id) && entry.state === 'fail');
    for (const subcommand of LAUNCH_SUBCOMMANDS) assert.equal(launchGate(subcommand, sample).ok, blocking.length === 0, subcommand);
  });
});

test('IT5 Guidance entry: every load kind yields the same launcher entry; the block parses as JSON', () => {
  const roots = ['/home/u/.claude/plugins/cache/m/agy/0.1.0', '/home/u/src/agy-plugin', '/opt/plugin-dir/agy'];
  const blocks = roots.map((root) => report(facts({ launcher: { registered: true, roots: [{ root }] } })).settingsBlock);
  assert.equal(new Set(blocks).size, 1);
  const json = JSON.parse(blocks[0].slice(blocks[0].indexOf('{'), blocks[0].lastIndexOf('}') + 1));
  assert.deepEqual(json.sandbox.excludedCommands, [`node "${DATA}/launcher/agy-launcher.mjs" *`]);
  assert.ok(blocks[0].includes('/home/u/.claude/settings.json'));
  const wildcard = report(facts({ settings: { ...enabled(), excludedCommands: values('user', `node "${DATA}/*/agy-launcher.mjs" *`) } }));
  assert.equal(wildcard.placement.kind, 'unconfirmed');
  assert.equal(wildcard.notices.length, 1);
});

test('IT5 Writable plugin root: a root in a sandbox-writable folder prints no entry and names the risk', () => {
  const cases = [
    { roots: ['/work/repo/plugin'] },
    { roots: ['/private/tmp/plugin'] },
    { roots: ['/extra/agy'], settings: { ...SETTINGS, additionalDirectories: values('user', '/extra') } },
    { roots: ['/allowed/agy'], settings: { ...SETTINGS, allowWrite: values('user', '/allowed') } },
    { roots: ['/edits/agy'], settings: { ...SETTINGS, editAllowPaths: values('project', '/edits') } },
    { roots: ['/real/target/agy'], settings: { ...SETTINGS, allowWrite: values('user', '/link') }, realPaths: { '/link': '/real/target' } },
  ];
  for (const { roots, settings = SETTINGS, realPaths = {} } of cases) {
    const built = report(facts({ settings, launcher: { registered: true, roots: roots.map((root) => ({ root })) }, folders: { ...facts().folders, realPaths } }));
    assert.ok(!built.settingsBlock.includes('excludedCommands'), roots[0]);
    assert.match(built.settingsBlock, /No exclusion entry is shown/, roots[0]);
    assert.match(launchGate('review', facts({ settings, signals: { sandboxRuntime: true }, launcher: { registered: true, roots: roots.map((root) => ({ root })) }, folders: { ...facts().folders, realPaths } })).error.message, /No exclusion entry is shown/);
  }
});

test('IT5 Writable plugin root: trailing globs and separators of allowWrite and Edit rules name the folder itself', () => {
  const roots = [{ root: '/home/u/dev/agy-plugin/plugins/agy' }];
  const cases = [
    { ...SETTINGS, editAllowPaths: values('user', '/home/u/dev/**') },
    { ...SETTINGS, editAllowPaths: values('project', '/home/u/dev/*') },
    { ...SETTINGS, editAllowPaths: values('local', '/home/u/dev/') },
    { ...SETTINGS, allowWrite: values('user', '/home/u/**') },
    { ...SETTINGS, additionalDirectories: values('user', '/home/u/dev//') },
  ];
  for (const settings of cases) {
    const listed = facts({ settings, launcher: { registered: true, roots } });
    assert.equal(retryParams(listed, 'in_sandbox', 'review').entry, 'risk', JSON.stringify(settings));
    assert.match(report(listed).settingsBlock, /No exclusion entry is shown/);
    assert.match(launchGate('review', { ...listed, signals: { sandboxRuntime: true } }).error.message, /No exclusion entry is shown/);
  }
  const sibling = facts({ settings: { ...SETTINGS, editAllowPaths: values('user', '/home/u/de/**') }, launcher: { registered: true, roots } });
  assert.equal(retryParams(sibling, 'in_sandbox', 'review').entry, 'print', 'a folder that only shares a name prefix covers nothing');
});

test('IT5 Install text: no candidate shows four install commands; an old agy still launches', () => {
  const verdict = launchGate('review', facts({ candidates: [] }));
  assert.deepEqual([verdict.error.type, verdict.error.reason], ['capability_missing', 'agy_not_found']);
  for (const command of INSTALL_COMMANDS) assert.ok(verdict.error.message.includes(command));
  const old = launchGate('task', facts({ installation: { ...INSTALLATION, version: '1.5.24', window: { version: '1.5.24', state: 'below_minimum', minimum: '1.5.25', entry: '1.5.20', exact: false } } }));
  assert.equal(old.ok, true);
  assert.equal(launchGate('review', facts({ delegated: true })).error.type, 'delegated_run');
});

test('IT5 Guidance table: every class and command error has one entry; one fix per cause', () => {
  const required = ['usage_error', 'invalid_state_root', 'delegated_run', 'node_unsupported', 'sandbox_retry.in_sandbox', 'sandbox_retry.root_denied', 'sandbox_retry.bind_denied', 'launcher_unregistered', 'capability_missing.agy_not_found', 'capability_missing.ide_launcher_only', 'sandbox_blocked', 'auth_required', 'network_error', 'startup_timeout', 'quota_exhausted', 'credit_exhausted', 'rate_limited', 'preparation_failed.agy_unavailable', 'profile_unconfirmed'];
  for (const id of required) assert.ok(GUIDANCE_IDS.includes(id), id);
  for (const id of GUIDANCE_IDS) {
    const entry = guidance(id, { version: '1.5.24', minimum: '1.5.25', channel: 'native', dataFolder: DATA, stateRoot: `${DATA}/state` });
    assert.ok(['sandbox', 'installation', 'sign-in', 'network', 'billing', 'configuration', 'state', 'host', 'usage'].includes(entry.family), id);
    assert.ok(['yes', 'no', 'after_fix'].includes(entry.retry), id);
    assert.ok(entry.text.length > 0, id);
  }
  assert.equal(guidance('quota_exhausted').retry, 'no');
  assert.throws(() => guidance('no_such_id'), /unknown guidance id/);
});
