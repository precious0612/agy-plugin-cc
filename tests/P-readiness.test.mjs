// SPDX-License-Identifier: Apache-2.0
/** @file Checks the readiness checks R1 to R21, the placement rules and the launch gate on fact fixtures. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GUIDANCE_IDS, INSTALL_COMMANDS, guidance } from '../plugins/agy/scripts/lib/guidance.mjs';
import { CHECK_IDS, LAUNCH_SUBCOMMANDS, evaluate, exclusionEntry, launchGate, placement, report, sandboxStopParams } from '../plugins/agy/scripts/lib/readiness.mjs';
import { forAll } from './generators.mjs';

const DATA = '/home/u/.claude/plugins/data/agy-inline';
const PLUGIN = '/home/u/.claude/plugins/cache/m/agy/0.1.0';
const pluginFacts = (path = PLUGIN, realPath = path) => ({ companion: `${path}/scripts/agy-companion.mjs`, pluginFolder: { path, realPath } });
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
  ...pluginFacts(),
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
  assert.deepEqual(CHECK_IDS, [...Array.from({ length: 19 }, (_, at) => `R${at + 1}`), 'R21']);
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

test('S2: a launch with SANDBOX_RUNTIME=1 stops with sandbox_retry and creates no job', () => {
  const verdict = launchGate('review', facts({ signals: { sandboxRuntime: true } }));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.error.type, 'sandbox_retry');
  assert.match(verdict.error.message, /^sandbox_retry: this call ran inside the Claude Code sandbox/);
  assert.ok(verdict.error.message.includes(exclusionEntry(pluginFacts().companion).replaceAll('"', '\\"')), 'the retry output carries the optional entry');
});

test('S3: sandbox enabled and no covering entry: the job records the unconfirmed placement', () => {
  const verdict = launchGate('review', facts({ settings: enabled() }));
  assert.deepEqual([verdict.ok, verdict.placement.kind, verdict.placement.disclosure], [true, 'unconfirmed', 'placement.unconfirmed']);
});

test('S4: a denied bind without a readable sandbox source stops with sandbox_retry and two causes', () => {
  const verdict = launchGate('task', facts({ bindProbe: { ok: false, code: 'EPERM' } }));
  assert.equal(verdict.placement.kind, 'bind_denied');
  assert.match(verdict.error.message, /a sandbox that a source the plugin cannot read enables, or another sandbox\. The call stopped at the listen check\./);
});

test('IT5 Sandbox detection: name signals and probes yield in_sandbox, root_denied or bind_denied', () => {
  for (const signals of [{ sandboxRuntime: true }, { srtSshProxyCommand: true }, { sandboxProxyLogin: true }]) assert.equal(placement(facts({ signals })).kind, 'in_sandbox');
  assert.equal(placement(facts({ rootProbe: { ok: false, code: 'EPERM' }, settings: enabled() })).kind, 'in_sandbox');
  assert.equal(placement(facts({ rootProbe: { ok: false, code: 'EPERM' } })).kind, 'root_denied');
  assert.equal(placement(facts({ bindProbe: { ok: false, code: 'EACCES' } })).kind, 'bind_denied');
});

test('IT5 Placement: excluded, unconfirmed, no_sandbox and hook with their recorded disclosures', () => {
  const entry = exclusionEntry(pluginFacts().companion);
  assert.equal(placement(facts({ settings: { ...enabled(), excludedCommands: values('user', entry) } })).kind, 'excluded');
  assert.equal(placement(facts({ settings: { ...enabled(), excludedCommands: values('managed', entry) } })).kind, 'excluded');
  assert.equal(placement(facts({ settings: { ...enabled(), excludedCommands: values('project', entry) } })).kind, 'unconfirmed');
  assert.equal(launchGate('setup', facts({ settings: { ...enabled(), excludedCommands: values('user', entry) } })).placement.kind, 'excluded');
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
      const { message } = verdict.error;
      assert.match(message, { in_sandbox: /placement check/, root_denied: /write check/, bind_denied: /listen check/ }[kind], `${kind} ${subcommand} names the failed check`);
      const outcome = kind === 'bind_denied'
        ? subcommand === 'setup' ? 'The call did not check agy.' : 'The call started no job and no agy run.'
        : { cancel: 'The call changed nothing, so no job was cancelled.', setup: 'The call changed nothing and did not check agy.' }[subcommand]
          ?? 'The call changed nothing and started no agy run.';
      assert.ok(message.split('\n').includes(outcome), `${kind} ${subcommand} names the outcome`);
      assert.ok(message.includes('The sandbox decision of the host stands.'), subcommand);
      assert.doesNotMatch(message, /run the same line|once more|dangerouslyDisableSandbox|with the sandbox disabled/, `${kind} ${subcommand} asks for no second run`);
    }
  }
  assert.match(launchGate('review', facts(stops.root_denied)).error.message, /refused a write\. Possible causes: .*another sandbox, or folder permissions/);
  const safe = pluginFacts('/plugins/agy ü');
  const line = `To check agy now, run this line in your own terminal: node "${safe.companion}" setup --state-root '${DATA}/state'`;
  assert.ok(launchGate('setup', facts({ ...stops.in_sandbox, ...safe })).error.message.split('\n').includes(line));
  assert.doesNotMatch(launchGate('review', facts({ ...stops.in_sandbox, ...safe })).error.message, /own terminal/);
});

test('a setup stop with a writable plugin withholds the terminal command', () => {
  const unsafe = pluginFacts('/work/repo/plugin');
  const risky = launchGate('setup', facts({ signals: { sandboxRuntime: true }, ...unsafe })).error.message;
  assert.doesNotMatch(risky, /To check agy now, run this line in your own terminal:/);
  assert.match(risky, /No exclusion entry is shown/);
  assert.doesNotMatch(risky, /entry below/);
});

test('an invoked or real plugin descendant that can be written withholds the exclusion entry', () => {
  const plugin = pluginFacts('/as invoked/agy', '/real/target/agy');
  for (const folder of ['/as invoked/agy/lib/private', '/real/target/agy/lib/private']) {
    const settings = { ...SETTINGS, allowWrite: values('user', folder) };
    const built = report(facts({ ...plugin, settings }));
    assert.ok(!built.settingsBlock.includes('excludedCommands'), folder);
    assert.ok(built.settingsBlock.split('\n').includes('No exclusion entry is shown: sandboxed commands can write the folder of this plugin or a part of it (/as invoked/agy).'));
    assert.deepEqual(built.notices, ['Sandboxed commands can write the folder of this plugin or a part of it: /as invoked/agy.']);
  }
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

const otherForm = (scope) => `An exclusion entry for the companion script in the ${scope} settings has another form or scope, so it does not cover /agy calls.`;
const outdated = (scope, covered = false) => covered
  ? `The ${scope} settings hold an exclusion entry for another version of this plugin. Remove it when no older session is open.`
  : `The ${scope} settings hold an exclusion entry for another version of this plugin, which does not cover this version. Add the entry shown here, and remove the other one when no older session is open.`;
const legacy = '/former config/agy-inline/launcher/agy-launcher.mjs';
const forVersion = (version) => pluginFacts(PLUGIN.replace('0.1.0', version)).companion;
const withEntries = (...entries) => ({ ...enabled(), excludedCommands: entries.flat() });

test('the exclusion entry changes with the companion location and the settings block parses as JSON', () => {
  const locations = [PLUGIN, '/home/u/src/agy-plugin', '/opt/plugin-dir/agy'];
  for (const path of locations) {
    const plugin = pluginFacts(path);
    const { settingsBlock, notices } = report(facts(plugin));
    assert.equal(settingsBlock.split('\n')[0], 'Claude Code sandbox: inside it, /agy:status and /agy:result still show stored jobs. A call that would start agy or change something stops there, names the failed check and changes nothing.');
    const json = JSON.parse(settingsBlock.slice(settingsBlock.indexOf('{'), settingsBlock.lastIndexOf('}') + 1));
    assert.deepEqual(json.sandbox.excludedCommands, [`node "${plugin.companion}" *`]);
    assert.ok(settingsBlock.includes('This optional entry in /home/u/.claude/settings.json runs every /agy command, /agy:setup included, outside the sandbox. Only you add it; the plugin and Claude never edit your settings:'));
    assert.ok(settingsBlock.includes('The entry names this plugin version. After each update of the plugin, run /agy:setup and put the new entry in its place.'));
    assert.deepEqual(notices, []);
  }
  for (const other of [`${PLUGIN}/*/agy-companion.mjs`, pluginFacts('/opt/plugin-dir/agy').companion]) {
    const shown = report(facts({ settings: { ...enabled(), excludedCommands: values('user', exclusionEntry(other)) } }));
    assert.equal(shown.placement.kind, 'unconfirmed');
    assert.deepEqual(shown.notices, [otherForm('user')]);
  }
  const old = report(facts({ settings: { ...enabled(), excludedCommands: values('user', 'node "/old/launcher/agy-launcher.mjs" *') } }));
  assert.equal(old.placement.kind, 'unconfirmed');
  assert.deepEqual(old.notices, []);
});

test('exclusion entries are classified in each scope without changing coverage', () => {
  const current = pluginFacts().companion;
  for (const scope of ['user', 'project', 'local', 'managed']) {
    const trusted = scope === 'user' || scope === 'managed';
    const cases = [
      ['legacy launcher', legacy, [outdated(scope)]],
      ['legacy launcher with arguments', `node "${legacy}" "/old/plugin" task --state-root '/old/state' *`, [outdated(scope)]],
      ['older companion', exclusionEntry(forVersion('0.0.9')), [outdated(scope)]],
      ['newer companion', `bash -c 'node "${forVersion('0.1.1')}" review --option *'`, [outdated(scope)]],
      ['current companion', exclusionEntry(current), trusted ? [] : [otherForm(scope)], trusted],
      ['current companion with an action', `node "${current}" review *`, [otherForm(scope)]],
      ['wildcard version', exclusionEntry(forVersion('*')), [otherForm(scope)]],
      ['wildcard cache path', exclusionEntry(forVersion('0.0.9').replace('/cache/m/', '/cache/*/')), [otherForm(scope)]],
      ['other plugin', exclusionEntry(forVersion('0.0.9').replace('/agy/', '/other/')), [otherForm(scope)]],
      ['other marketplace', exclusionEntry(forVersion('0.0.9').replace('/cache/m/', '/cache/other/')), [otherForm(scope)]],
      ['non-string', [forVersion('0.0.9')], []],
      ['legacy launcher for another data folder', legacy.replace('agy-inline', 'agy-other'), []],
    ];
    for (const [label, value, notices, covered = false] of cases) {
      const built = report(facts({ settings: withEntries(values(scope, value)) }));
      assert.deepEqual(built.notices, notices, `${scope}: ${label}`);
      assert.equal(built.placement.kind, covered ? 'excluded' : 'unconfirmed', `${scope}: ${label}`);
    }
  }
});

test('outdated entries produce one notice per scope and only trusted coverage changes its wording', () => {
  for (const coveringScope of ['user', 'project', 'local', 'managed']) {
    const covered = coveringScope === 'user' || coveringScope === 'managed';
    const scopes = ['local', 'user', 'project', 'managed'];
    const entries = scopes.flatMap((scope) => values(scope, legacy, exclusionEntry(forVersion('0.1.1')), legacy));
    const sample = facts({ settings: withEntries(entries, values(coveringScope, exclusionEntry(pluginFacts().companion))) });
    const notices = scopes.map((scope) => outdated(scope, covered));
    const built = report(sample);
    assert.deepEqual(built.notices, [
      ...(covered ? [] : [otherForm(coveringScope)]),
      ...notices,
    ]);
    const { message } = launchGate('review', { ...sample, signals: { sandboxRuntime: true } }).error;
    assert.deepEqual(message.split('\n').filter((line) => line.includes('another version')), notices);
  }
});

test('withholding the entry suppresses outdated notices in the report and each stop', () => {
  const settings = { ...SETTINGS, excludedCommands: values('managed', legacy, exclusionEntry(forVersion('0.1.1'))) };
  const unsafe = { ...pluginFacts(), folders: { workingFolder: { path: PLUGIN, realPath: PLUGIN } } };
  const built = report(facts({ ...unsafe, settings }));
  assert.deepEqual(built.notices, [`Sandboxed commands can write the folder of this plugin or a part of it: ${PLUGIN}.`]);
  assert.match(built.settingsBlock, /No exclusion entry is shown/);
  const stops = {
    in_sandbox: { signals: { sandboxRuntime: true } },
    root_denied: { rootProbe: { ok: false } },
    bind_denied: { bindProbe: { ok: false } },
  };
  for (const [kind, stop] of Object.entries(stops)) {
    const shown = launchGate('review', facts({ ...stop, settings }));
    assert.equal(shown.error.reason, kind);
    assert.ok(shown.error.message.split('\n').includes(outdated('managed')));
    const verdict = launchGate('review', facts({ ...unsafe, ...stop, settings }));
    assert.equal(verdict.error.type, 'sandbox_retry');
    assert.equal(verdict.error.reason, kind);
    assert.match(verdict.error.message, /No exclusion entry is shown/);
    assert.doesNotMatch(verdict.error.message, /another version|another form or scope/);
  }
  assert.deepEqual(report(facts({ platform: 'win32', settings })).notices, []);
});

test('a plugin outside the cache recognizes only the old launcher', () => {
  const settings = withEntries(values('local', exclusionEntry(forVersion('0.1.1'))), values('user', legacy));
  const outside = facts({ ...pluginFacts('/opt/plugins/agy/0.1.0'), settings });
  assert.deepEqual(report(outside).notices, [otherForm('local'), outdated('user')]);
  const { message } = launchGate('review', { ...outside, signals: { sandboxRuntime: true } }).error;
  assert.deepEqual(message.split('\n').filter((line) => line.includes('another version')), [outdated('user')]);
});

test('a plugin in a sandbox-writable folder prints no entry and names the folder as invoked', () => {
  const cases = [
    { plugin: pluginFacts('/work/repo/plugin') },
    { plugin: pluginFacts('/private/tmp/plugin') },
    { plugin: pluginFacts('/extra/agy'), settings: { ...SETTINGS, additionalDirectories: values('user', '/extra') } },
    { plugin: pluginFacts('/allowed/agy'), settings: { ...SETTINGS, allowWrite: values('user', '/allowed') } },
    { plugin: pluginFacts('/edits/agy'), settings: { ...SETTINGS, editAllowPaths: values('project', '/edits') } },
    { plugin: pluginFacts('/as invoked/agy', '/real/target/agy'), settings: { ...SETTINGS, allowWrite: values('user', '/link') }, realPaths: { '/link': '/real/target' } },
  ];
  for (const { plugin, settings = SETTINGS, realPaths = {} } of cases) {
    const entryFacts = facts({ settings, ...plugin, folders: { ...facts().folders, realPaths } });
    const built = report(entryFacts);
    const { path } = plugin.pluginFolder;
    const withheld = `No exclusion entry is shown: sandboxed commands can write the folder of this plugin or a part of it (${path}).`;
    assert.ok(!built.settingsBlock.includes('excludedCommands'), path);
    assert.ok(built.settingsBlock.split('\n').includes(withheld), path);
    assert.ok(built.settingsBlock.includes('A sandboxed command could rewrite its program, and Claude Code would then run it outside the sandbox with full access.'));
    assert.deepEqual(built.notices, [`Sandboxed commands can write the folder of this plugin or a part of it: ${path}.`]);
    assert.ok(launchGate('review', { ...entryFacts, signals: { sandboxRuntime: true } }).error.message.split('\n').includes(withheld), path);
  }
});

test('a writable or unreadable place on the companion path withholds the entry and keeps its facts internal', () => {
  const plugin = pluginFacts('/as invoked/agy', '/real/target/agy');
  const priorKeys = Object.keys(report(facts(plugin)).facts);
  for (const places of [['/work/repo/agy-link'], null]) {
    const built = report(facts({ ...plugin, pluginFolder: { ...plugin.pluginFolder, places } }));
    assert.ok(!built.settingsBlock.includes('excludedCommands'));
    assert.deepEqual(built.notices, [`Sandboxed commands can write the folder of this plugin or a part of it: ${plugin.pluginFolder.path}.`]);
    assert.deepEqual(Object.keys(built.facts), priorKeys);
  }
});

test('trailing globs and separators of allowWrite and Edit rules name the folder itself', () => {
  const plugin = pluginFacts('/home/u/dev/agy-plugin/plugins/agy');
  const cases = [
    { ...SETTINGS, editAllowPaths: values('user', '/home/u/dev/**') },
    { ...SETTINGS, editAllowPaths: values('project', '/home/u/dev/*') },
    { ...SETTINGS, editAllowPaths: values('local', '/home/u/dev/') },
    { ...SETTINGS, allowWrite: values('user', '/home/u/**') },
    { ...SETTINGS, additionalDirectories: values('user', '/home/u/dev//') },
  ];
  for (const settings of cases) {
    const listed = facts({ settings, ...plugin });
    assert.equal(sandboxStopParams(listed, 'in_sandbox', 'review').entry, 'risk', JSON.stringify(settings));
    assert.match(report(listed).settingsBlock, /No exclusion entry is shown/);
    assert.match(launchGate('review', { ...listed, signals: { sandboxRuntime: true } }).error.message, /No exclusion entry is shown/);
  }
  const sibling = facts({ settings: { ...SETTINGS, editAllowPaths: values('user', '/home/u/de/**') }, ...plugin });
  assert.equal(sandboxStopParams(sibling, 'in_sandbox', 'review').entry, 'print', 'a folder that only shares a name prefix covers nothing');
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
  const required = ['usage_error', 'invalid_state_root', 'delegated_run', 'node_unsupported', 'sandbox_retry.in_sandbox', 'sandbox_retry.root_denied', 'sandbox_retry.bind_denied', 'capability_missing.agy_not_found', 'capability_missing.ide_launcher_only', 'sandbox_blocked', 'auth_required', 'network_error', 'startup_timeout', 'quota_exhausted', 'credit_exhausted', 'rate_limited', 'preparation_failed.agy_unavailable', 'profile_unconfirmed'];
  for (const id of required) assert.ok(GUIDANCE_IDS.includes(id), id);
  for (const id of GUIDANCE_IDS) {
    const entry = guidance(id, { version: '1.5.24', minimum: '1.5.25', channel: 'native', exclusion: exclusionEntry(pluginFacts().companion), stateRoot: `${DATA}/state` });
    assert.ok(['sandbox', 'installation', 'sign-in', 'network', 'billing', 'configuration', 'state', 'host', 'usage'].includes(entry.family), id);
    assert.ok(['yes', 'no', 'after_fix'].includes(entry.retry), id);
    assert.ok(entry.text.length > 0, id);
  }
  assert.equal(guidance('quota_exhausted').retry, 'no');
  assert.throws(() => guidance('no_such_id'), /unknown guidance id/);
});
