// SPDX-License-Identifier: Apache-2.0
/** @file Checks the context detector, the settings reader, the defaults files, the launcher registry, the agy resolution and the entry guards in temporary folders. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { cachedInstallation, probe, resolve } from '../plugins/agy/scripts/lib/agy-install.mjs';
import { detect, hostVersion, probeBind, probeRoot, sandboxSignals } from '../plugins/agy/scripts/lib/context.mjs';
import { readHostSettings } from '../plugins/agy/scripts/lib/host-settings.mjs';
import { keepLauncher, launcherKey, registeredRoots } from '../plugins/agy/scripts/lib/launcher-registry.mjs';
import { placement, riskyRoots } from '../plugins/agy/scripts/lib/readiness.mjs';
import { checkRootAcl, judgeAcl, probeFolder, readDefaults, writeDefault } from '../plugins/agy/scripts/lib/state-defaults.mjs';
import { forAll, randomString } from './generators.mjs';
import { FAKE_AGY, PLUGIN_ROOT, installFakeAgyOnPath, makeTempDir, parseNdjson, runNode } from './helpers.mjs';

const POSIX = process.platform !== 'win32';
const ROOT_USER = POSIX && process.getuid() === 0;
const LIB = join(PLUGIN_ROOT, 'scripts', 'lib');

const stateRootIn = (base) => {
  const stateRoot = join(base, 'config', 'plugins', 'data', 'agy-inline', 'state');
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  return stateRoot;
};

test('sandbox signals: names, the sandbox proxy login and a user loopback proxy', () => {
  assert.deepEqual(sandboxSignals({ SANDBOX_RUNTIME: '1', SRT_SSH_PROXY_COMMAND: 'nc' }), { sandboxRuntime: true, srtSshProxyCommand: true, sandboxProxyLogin: false });
  assert.equal(sandboxSignals({ HTTPS_PROXY: 'http://srt:secret@127.0.0.1:8080' }).sandboxProxyLogin, true);
  assert.equal(sandboxSignals({ all_proxy: 'socks5://srt.abc@localhost:1080' }).sandboxProxyLogin, true);
  assert.equal(sandboxSignals({ HTTP_PROXY: 'http://me@127.0.0.1:3128' }).sandboxProxyLogin, false);
  assert.equal(sandboxSignals({ HTTP_PROXY: 'http://srt@proxy.example:3128' }).sandboxProxyLogin, false);
});

test('the root and bind probes report success and the denial code', { skip: !POSIX || ROOT_USER }, async (t) => {
  const base = makeTempDir(t);
  assert.deepEqual(probeRoot(base), { ok: true, code: null });
  assert.deepEqual(readdirSync(base), []);
  const locked = join(base, 'locked');
  mkdirSync(locked, { mode: 0o500 });
  const denied = probeRoot(locked);
  chmodSync(locked, 0o700);
  assert.deepEqual(denied, { ok: false, code: 'EACCES' });
  assert.deepEqual(await probeBind(), { ok: true, code: null });
  const env = { SHELL: '/bin/zsh' };
  assert.deepEqual(Object.keys(detect(env)), ['platform', 'shell', 'nodeVersion', 'hostKind']);
  const full = detect({ ...env, SANDBOX_RUNTIME: '1', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }, locked, { bindProbe: { ok: true, code: null }, hookLaunch: true });
  assert.deepEqual([full.signals.sandboxRuntime, full.rootProbe.code, full.hookLaunch, full.envPolicies.subprocessEnvScrub], [true, null, true, true]);
});

test('HostVersion: the newest transcript record with a version field; an absent record names its reason', (t) => {
  const base = makeTempDir(t);
  const transcript = join(base, 'transcript.jsonl');
  writeFileSync(transcript, [JSON.stringify({ version: '2.1.330' }), JSON.stringify({ version: '2.1.334', type: 'user' }), JSON.stringify({ type: 'summary' }), ''].join('\n'));
  const starts = [{ transcriptPath: null }, { transcriptPath: transcript }];
  assert.deepEqual(hostVersion(base, 'abc', { readStarts: () => starts }), { version: '2.1.334', reason: null });
  assert.match(hostVersion(base, 'abc', { readStarts: () => [] }).reason, /hooks did not run/);
  assert.equal(hostVersion(base, null).reason, 'no session id');
});

test('the settings reader takes the user file above the state root and reads project, local and managed files with drop-ins', (t) => {
  const base = makeTempDir(t);
  const stateRoot = stateRootIn(base);
  const workspace = join(base, 'repo');
  const managed = join(base, 'managed');
  mkdirSync(join(workspace, '.claude'), { recursive: true });
  mkdirSync(join(managed, 'managed-settings.d'), { recursive: true });
  writeFileSync(join(base, 'config', 'settings.json'), JSON.stringify({ sandbox: { enabled: true, excludedCommands: ['node "x" *'], filesystem: { allowWrite: ['~/shared'] } }, permissions: { allow: ['Edit(//edits/**)', 'Bash(ls)'] } }));
  writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: false } }));
  writeFileSync(join(workspace, '.claude', 'settings.local.json'), '{ not json');
  writeFileSync(join(managed, 'managed-settings.json'), JSON.stringify({ allowManagedHooksOnly: true }));
  writeFileSync(join(managed, 'managed-settings.d', '10-extra.json'), JSON.stringify({ permissions: { additionalDirectories: ['/extra'], disableBypassPermissionsMode: 'disable' } }));
  const view = readHostSettings(stateRoot, null, workspace, 'linux', { managedDir: managed, home: '/home/u' });
  assert.equal(view.userFile, join(base, 'config', 'settings.json'));
  assert.deepEqual(view.sources.map((source) => [source.scope, source.state]), [['user', 'read'], ['project', 'read'], ['local', 'invalid'], ['managed', 'read'], ['managed', 'read']]);
  assert.deepEqual(view.sandboxEnabled, [{ scope: 'user', value: true }, { scope: 'project', value: false }]);
  assert.deepEqual(view.allowWrite, [{ scope: 'user', value: '/home/u/shared' }]);
  assert.deepEqual(view.editAllowPaths, [{ scope: 'user', value: '/edits/**' }]);
  assert.deepEqual(view.additionalDirectories, [{ scope: 'managed', value: '/extra' }]);
  assert.deepEqual(view.policies.allowManagedHooksOnly, [{ scope: 'managed', value: true }]);
  assert.equal(readHostSettings(stateRoot, join(base, 'other'), workspace, 'linux', { managedDir: null }).userFile, null, 'a visible CLAUDE_CONFIG_DIR that names another folder leaves the user file unknown');
  assert.equal(readHostSettings(stateRoot, join(base, 'config'), workspace, 'linux', { managedDir: null }).userFile, join(base, 'config', 'settings.json'));
});

test('IT5 Placement: a managed drop-in that the reader reads later overrides managed-settings.json, both ways', (t) => {
  const base = makeTempDir(t);
  const stateRoot = stateRootIn(base);
  const workspace = join(base, 'repo');
  mkdirSync(workspace);
  const placementWith = (baseValue, dropInValue) => {
    const managed = join(base, `managed-${baseValue}-${dropInValue}`);
    mkdirSync(join(managed, 'managed-settings.d'), { recursive: true });
    writeFileSync(join(managed, 'managed-settings.json'), JSON.stringify({ sandbox: { enabled: baseValue } }));
    writeFileSync(join(managed, 'managed-settings.d', '50-sandbox.json'), JSON.stringify({ sandbox: { enabled: dropInValue } }));
    const settings = readHostSettings(stateRoot, null, workspace, 'linux', { managedDir: managed, home: '/home/u' });
    const probe = { ok: true, code: null };
    return placement({ platform: 'linux', signals: {}, rootProbe: probe, bindProbe: probe, hookLaunch: false, settings, dataFolder: join(stateRoot, '..') }).kind;
  };
  assert.deepEqual([placementWith(false, true), placementWith(true, false)], ['unconfirmed', 'no_sandbox']);
});

test('IT5 Writable plugin root: the glob paths that the reader keeps for Edit rules and allowWrite reach the check', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const stateRoot = stateRootIn(base);
  const workspace = join(base, 'repo');
  mkdirSync(workspace);
  writeFileSync(join(base, 'config', 'settings.json'), JSON.stringify({ sandbox: { filesystem: { allowWrite: ['~/shared/**'] } }, permissions: { allow: ['Edit(~/dev/**)', 'Edit(//opt/plugins/**)'] } }));
  const settings = readHostSettings(stateRoot, null, workspace, 'linux', { managedDir: null, home: '/home/u' });
  const roots = ['/home/u/dev/agy/plugins/agy', '/home/u/shared/agy', '/opt/plugins/agy', '/home/u/other/agy'].map((root) => ({ root }));
  const folders = { workingFolder: { path: workspace, realPath: workspace }, tmpdir: null, realPaths: {} };
  assert.deepEqual(riskyRoots({ settings, folders, launcher: { registered: true, roots } }), ['/home/u/dev/agy/plugins/agy', '/home/u/shared/agy', '/opt/plugins/agy']);
});

test('M5-transfer-setup-env#4: the settings reader anchors a "/path" Edit rule at its settings source and a "//path" rule at the file-system root', (t) => {
  const base = makeTempDir(t);
  const stateRoot = stateRootIn(base);
  const workspace = join(base, 'repo');
  const managed = join(base, 'managed');
  mkdirSync(join(workspace, '.claude'), { recursive: true });
  mkdirSync(join(managed, 'managed-settings.d'), { recursive: true });
  const editRules = (...paths) => JSON.stringify({ permissions: { allow: paths.map((path) => `Edit(${path})`) } });
  writeFileSync(join(base, 'config', 'settings.json'), editRules('/plugins/**', '//opt/tools/**', '~/dev/**'));
  writeFileSync(join(workspace, '.claude', 'settings.json'), editRules('/src/**'));
  writeFileSync(join(workspace, '.claude', 'settings.local.json'), editRules('/notes'));
  writeFileSync(join(managed, 'managed-settings.json'), editRules('/policy/**'));
  writeFileSync(join(managed, 'managed-settings.d', '10-extra.json'), editRules('/drop-in/**'));
  const view = readHostSettings(stateRoot, null, workspace, 'linux', { managedDir: managed, home: '/home/u' });
  assert.deepEqual(view.editAllowPaths, [
    { scope: 'user', value: join(base, 'config', 'plugins', '**') },
    { scope: 'user', value: '/opt/tools/**' },
    { scope: 'user', value: '/home/u/dev/**' },
    { scope: 'project', value: join(workspace, 'src', '**') },
    { scope: 'local', value: join(workspace, 'notes') },
    { scope: 'managed', value: join(managed, 'policy', '**') },
    { scope: 'managed', value: join(managed, 'drop-in', '**') },
  ]);
});

test('M5-transfer-setup-env#4 (generated): a "/path" Edit rule names the same path below its source root, and a "//path" rule the path from the file-system root', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const stateRoot = stateRootIn(base);
  const config = join(base, 'config');
  const workspace = join(base, 'repo');
  mkdirSync(join(workspace, '.claude'), { recursive: true });
  const segment = (random) => randomString(random, 'abcdefghijklmnopqrstuvwxyz0123456789-_', 7) || 'x';
  forAll(25, 4104, (random) => {
    const parts = Array.from({ length: 1 + Math.floor(random() * 3) }, () => segment(random));
    const relative = [...parts, ...(random() < 0.5 ? ['**'] : [])].join('/');
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { allow: [`Edit(/${relative})`, `Edit(//${relative})`, `Edit(~/${relative})`] } }));
    writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: [`Edit(/${relative})`] } }));
    const view = readHostSettings(stateRoot, null, workspace, 'linux', { managedDir: null, home: '/home/u' });
    assert.deepEqual(view.editAllowPaths, [
      { scope: 'user', value: `${config}/${relative}` },
      { scope: 'user', value: `/${relative}` },
      { scope: 'user', value: `/home/u/${relative}` },
      { scope: 'project', value: `${workspace}/${relative}` },
    ]);
  });
});

test('M5-transfer-setup-env#4: the writable-root check reads a "/path" Edit rule of the user file under the configuration folder and one of the project file under the workspace', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const stateRoot = stateRootIn(base);
  const workspace = join(base, 'repo');
  mkdirSync(join(workspace, '.claude'), { recursive: true });
  writeFileSync(join(base, 'config', 'settings.json'), JSON.stringify({ permissions: { allow: ['Edit(/plugins/**)'] } }));
  writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Edit(/tools/**)'] } }));
  const settings = readHostSettings(stateRoot, null, workspace, 'linux', { managedDir: null, home: '/home/u' });
  const roots = [join(base, 'config', 'plugins', 'cache', 'm', 'agy', '0.1.0'), join(workspace, 'tools', 'agy'), '/plugins/cache/m/agy/0.1.0', '/tools/agy'].map((root) => ({ root }));
  const elsewhere = join(base, 'elsewhere');
  const folders = { workingFolder: { path: elsewhere, realPath: elsewhere }, tmpdir: null, realPaths: {} };
  assert.deepEqual(riskyRoots({ settings, folders, launcher: { registered: true, roots } }), [roots[0].root, roots[1].root]);
});

test('IT5 Defaults files: three concurrent setups with three flags keep all three values', async (t) => {
  const stateRoot = stateRootIn(makeTempDir(t));
  assert.deepEqual(readDefaults(stateRoot).values['max-parallel'], { value: 3, source: 'code' });
  const writer = (name, value) =>
    new Promise((done) => {
      const script = `import('${join(LIB, 'state-defaults.mjs')}').then((m) => m.writeDefault(${JSON.stringify(stateRoot)}, ${JSON.stringify(name)}, ${JSON.stringify(value)}))`;
      spawn(process.execPath, ['-e', script], { stdio: 'ignore' }).once('exit', done);
    });
  await Promise.all([writer('max-parallel', 2), writer('update-hold', true), writer('conversation-cleanup', true)]);
  const view = readDefaults(stateRoot);
  assert.deepEqual(Object.fromEntries(Object.entries(view.values).map(([name, entry]) => [name, [entry.value, entry.source]])), {
    'max-parallel': [2, 'setup'],
    'update-hold': [true, 'setup'],
    'conversation-cleanup': [true, 'setup'],
  });
  writeFileSync(join(stateRoot, 'defaults', 'max-parallel.json'), JSON.stringify({ schemaVersion: 1, value: 9 }));
  assert.deepEqual([readDefaults(stateRoot).values['max-parallel'].value, readDefaults(stateRoot).invalid], [3, ['max-parallel']]);
  assert.throws(() => writeDefault(stateRoot, 'max-parallel', 4), /invalid value/);
  const folder = probeFolder(stateRoot);
  assert.deepEqual(readdirSync(folder.path), []);
  folder.remove();
  assert.deepEqual(readdirSync(join(stateRoot, 'setup')), []);
});

test('IT5 Windows root check: an extra allow entry ends invalid_state_root; setup reports R19 (POSIX passes without a spawn)', () => {
  assert.deepEqual(checkRootAcl('/nowhere'), POSIX ? { ok: true, entries: [] } : checkRootAcl('/nowhere'));
  const user = 'S-1-5-21-1-2-3-1001';
  assert.deepEqual(judgeAcl({ owner: user, user, rules: [{ sid: user, type: 'Allow', rights: 2032127 }, { sid: 'S-1-5-18', type: 'Allow', rights: 2032127 }] }), { ok: true, entries: [] });
  assert.deepEqual(judgeAcl({ owner: user, user, rules: [{ sid: 'S-1-5-11', type: 'Allow', rights: 0x116 }, { sid: 'S-1-1-0', type: 'Allow', rights: 0x20089 }] }), { ok: false, entries: ['S-1-5-11'] });
  assert.equal(judgeAcl({ owner: 'S-1-5-32-544', user, rules: [] }).ok, false);
});

test('IT5 Windows root check: a foreign allow entry with generic write rights fails the check', () => {
  const user = 'S-1-5-21-1-2-3-1001';
  const other = 'S-1-5-21-1-2-3-1002';
  const judged = (rights, sid = other, type = 'Allow') => judgeAcl({ owner: user, user, rules: [{ sid, type, rights }] });
  // WHY: the query casts the rights to a signed 32-bit integer, so GENERIC_READ arrives negative.
  for (const rights of [0x40000000, 0x10000000, 0x80000000 | 0x40000000, 0x80000000 | 0x10000000]) assert.deepEqual(judged(rights), { ok: false, entries: [other] }, String(rights));
  for (const rights of [0x80000000 | 0, 0x20000000, 0x1200a9]) assert.deepEqual(judged(rights), { ok: true, entries: [] }, String(rights));
  for (const sid of [user, 'S-1-5-18', 'S-1-5-32-544']) assert.equal(judged(0x10000000, sid).ok, true, sid);
  assert.equal(judged(0x40000000, other, 'Deny').ok, true, 'a deny entry grants nothing');
});

test('IT5 Stable launcher: SessionStart and setup write it; sandboxed calls cannot; equal bytes', async (t) => {
  const data = join(makeTempDir(t), 'agy-inline');
  mkdirSync(data);
  const keep = () =>
    new Promise((done) => {
      const script = `import('${join(LIB, 'launcher-registry.mjs')}').then((m) => m.keepLauncher(${JSON.stringify(PLUGIN_ROOT)}, ${JSON.stringify(data)}))`;
      spawn(process.execPath, ['-e', script], { stdio: 'ignore' }).once('exit', done);
    });
  await Promise.all([keep(), keep()]);
  assert.equal(readFileSync(join(data, 'launcher', 'agy-launcher.mjs'), 'utf8'), readFileSync(join(PLUGIN_ROOT, 'scripts', 'agy-launcher.mjs'), 'utf8'));
  const [entry] = registeredRoots(data);
  assert.deepEqual(Object.keys(entry), ['root', 'pluginVersion', 'schemaVersion']);
  assert.equal(entry.pluginVersion, JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version);
  writeFileSync(join(data, 'launcher', 'roots', 'ffffffffffffffff.json'), JSON.stringify({ root: entry.root }));
  assert.equal(registeredRoots(data).length, 1, 'an entry under another key counts as absent');
  if (POSIX && !ROOT_USER) {
    const copy = join(data, '..', 'copy');
    mkdirSync(join(copy, 'scripts'), { recursive: true });
    writeFileSync(join(copy, 'scripts', 'agy-launcher.mjs'), readFileSync(join(PLUGIN_ROOT, 'scripts', 'agy-launcher.mjs')));
    chmodSync(join(data, 'launcher', 'roots'), 0o500);
    const sandboxed = (() => {
      try {
        keepLauncher(copy, data);
        return null;
      } catch (error) {
        return error.code;
      }
    })();
    chmodSync(join(data, 'launcher', 'roots'), 0o700);
    assert.equal(sandboxed, 'EACCES', 'a call that cannot write the data folder cannot register a root');
  }
});

test('IT5 Stable launcher: a stale entry that a concurrent call removes first counts as removed', (t) => {
  const data = join(makeTempDir(t), 'agy-inline');
  const roots = join(data, 'launcher', 'roots');
  mkdirSync(roots, { recursive: true });
  const stale = join(roots, '0000000000000000.json');
  writeFileSync(stale, JSON.stringify({ root: join(data, 'removed-plugin-root') }));
  const unlink = fs.unlinkSync;
  // WHY: the other call wins the race, so the stale entry is gone when this call unlinks it.
  fs.unlinkSync = (path) => {
    if (path === stale && existsSync(path)) unlink(path);
    return unlink(path);
  };
  syncBuiltinESMExports();
  try {
    keepLauncher(PLUGIN_ROOT, data);
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(roots), [`${launcherKey(realpathSync(PLUGIN_ROOT))}.json`]);
});

test('IT5 Stable launcher: concurrent calls prune the same stale entries without an error', async (t) => {
  const data = join(makeTempDir(t), 'agy-inline');
  const roots = join(data, 'launcher', 'roots');
  mkdirSync(roots, { recursive: true });
  for (let index = 0; index < 40; index += 1) writeFileSync(join(roots, `${String(index).padStart(16, '0')}.json`), JSON.stringify({ root: join(data, `gone-${index}`) }));
  const keep = () =>
    new Promise((done) => {
      const script = `import('${join(LIB, 'launcher-registry.mjs')}').then((m) => m.keepLauncher(${JSON.stringify(PLUGIN_ROOT)}, ${JSON.stringify(data)}))`;
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
      const errors = [];
      child.stderr.on('data', (chunk) => errors.push(chunk));
      child.once('close', (code) => done({ code, stderr: Buffer.concat(errors).toString('utf8') }));
    });
  const runs = await Promise.all(Array.from({ length: 6 }, keep));
  assert.deepEqual(runs, Array.from({ length: 6 }, () => ({ code: 0, stderr: '' })));
  assert.deepEqual(readdirSync(roots), [`${launcherKey(realpathSync(PLUGIN_ROOT))}.json`]);
});

test('IT5 Plugin update: the printed entry stays equal; an unregistered root ends launcher_unregistered', (t) => {
  const data = join(makeTempDir(t), 'agy-inline');
  mkdirSync(data);
  keepLauncher(PLUGIN_ROOT, data);
  const launcher = join(data, 'launcher', 'agy-launcher.mjs');
  const other = join(data, '..', 'other-root');
  mkdirSync(other);
  const fixed = runNode(launcher, [other, 'status', '--json']);
  assert.equal(fixed.status, 1);
  assert.match(fixed.stdout, /"type":"launcher_unregistered"/);
  assert.equal(launcherKey('/a').length, 16);
});

test('IT7-D13 (P part): launcher and companion guard exit 0 under --inject, launcher_unregistered too', (t) => {
  const data = join(makeTempDir(t), 'agy-inline');
  mkdirSync(data);
  keepLauncher(PLUGIN_ROOT, data);
  const injected = runNode(join(data, 'launcher', 'agy-launcher.mjs'), [join(data, '..'), 'status', '--inject']);
  assert.deepEqual([injected.status, injected.stderr], [0, '']);
  assert.match(injected.stdout, /^launcher_unregistered: /);
  const OLD_NODE = ['--import', 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"20.1.0"})'];
  const companion = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
  const oldInject = runNode(OLD_NODE[0], [OLD_NODE[1], companion, 'status', '--inject']);
  assert.deepEqual([oldInject.status, oldInject.stdout.startsWith('node_unsupported: '), oldInject.stderr], [0, true, '']);
});

test('IT5 Node.js guard: below the floor the companion prints node_unsupported; one startup notice', (t) => {
  const OLD_NODE = ['--import', 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"20.1.0"})'];
  const companion = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
  const fixed = runNode(OLD_NODE[0], [OLD_NODE[1], companion, 'setup']);
  assert.deepEqual([fixed.status, fixed.stdout], [1, '']);
  assert.match(fixed.stderr, /^node_unsupported: .*20\.1\.0/);
  const data = makeTempDir(t);
  const hook = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: data, AGYCC_DELEGATED: '' };
  const startup = runNode(OLD_NODE[0], [OLD_NODE[1], hook, 'SessionStart'], { env, input: JSON.stringify({ source: 'startup' }) });
  assert.match(JSON.parse(startup.stdout).systemMessage, /^node_unsupported: /);
  const resume = runNode(OLD_NODE[0], [OLD_NODE[1], hook, 'SessionStart'], { env, input: JSON.stringify({ source: 'resume' }) });
  assert.equal(resume.stdout, '');
  assert.equal(runNode(OLD_NODE[0], [OLD_NODE[1], hook, 'SessionEnd'], { env, input: '{}' }).stdout, '');
  assert.deepEqual(readdirSync(data), []);
});

test('IT5 Resolution: PATH order, relative entries, override, .old, Windows scripts, IDE paths', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const record = join(base, 'record');
  const folders = Object.fromEntries(['first', 'old', 'broken', 'plain', 'ide/Antigravity.app/bin', 'home/.antigravity/bin', 'home/.local/bin', 'home/.gemini/bin', 'cask/Caskroom/antigravity-cli/1.5.25'].map((name) => [name, join(base, name)]));
  for (const folder of Object.values(folders)) mkdirSync(folder, { recursive: true });
  for (const name of ['ide/Antigravity.app/bin', 'home/.antigravity/bin', 'home/.local/bin', 'home/.gemini/bin', 'cask/Caskroom/antigravity-cli/1.5.25']) installFakeAgyOnPath(folders[name]);
  installFakeAgyOnPath(folders.first);
  writeFileSync(join(folders.old, 'agy.exe.1733.old'), '');
  symlinkSync(join(base, 'missing'), join(folders.broken, 'agy'));
  writeFileSync(join(folders.plain, 'agy'), '#!/bin/sh\n');
  chmodSync(join(folders.plain, 'agy'), 0o644);
  const env = {
    ...process.env,
    HOME: join(base, 'home'),
    FAKE_AGY_RECORD: record,
    AGYCC_AGY_PATH: '',
    PATH: ['', 'relative/bin', folders.broken, folders.plain, folders['ide/Antigravity.app/bin'], folders['home/.antigravity/bin'], folders['home/.gemini/bin'], folders.first, folders.old].join(':'),
  };
  const verdicts = resolve(env, 'darwin', { versions: true });
  assert.deepEqual(
    verdicts.map((verdict) => [verdict.path.slice(base.length + 1), verdict.verdict, verdict.reason]),
    [
      ['broken/agy', 'skipped', 'broken_link'],
      ['plain/agy', 'skipped', 'not_executable'],
      ['ide/Antigravity.app/bin/agy', 'skipped', 'ide_folder'],
      ['home/.antigravity/bin/agy', 'skipped', 'ide_folder'],
      ['first/agy', 'selected', null],
      ['home/.local/bin/agy', 'passed', null],
    ],
  );
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  assert.equal(calls.length, 2, 'the fake records no run of an IDE candidate');
  const bad = resolve({ ...env, PATH: folders.first, FAKE_AGY_VERSION: '1.5.25 (beta)' }, 'darwin', { versions: true });
  assert.deepEqual(bad.map((verdict) => verdict.reason), ['version_form', 'version_form']);
  assert.deepEqual(resolve({ AGYCC_AGY_PATH: 'relative/agy' }, 'darwin').map((verdict) => verdict.reason), ['relative_entry']);
  assert.deepEqual(resolve({ AGYCC_AGY_PATH: FAKE_AGY }, 'darwin').map((verdict) => verdict.verdict), ['selected']);
});

test('the installation probe records the channel, the help flags, ACP initialize and the cache entry', { skip: !POSIX }, async (t) => {
  const base = makeTempDir(t);
  const stateRoot = stateRootIn(base);
  const cask = join(base, 'Caskroom', 'antigravity-cli', '1.5.25');
  mkdirSync(cask, { recursive: true });
  const binary = installFakeAgyOnPath(cask);
  const env = { ...process.env, FAKE_AGY_MODE: 'P-probes', FAKE_AGY_RECORD: join(base, 'record') };
  const probed = await probe({ path: binary, command: binary, prefix: [], source: 'path' }, { env, cwd: base, stateRoot });
  assert.equal(probed.ok, true);
  assert.deepEqual([probed.record.channel, probed.record.helpFlags, probed.record.acpProtocolVersion, probed.record.window.state], ['homebrew', { inputFormat: true, outputFormat: true }, 1, 'recorded']);
  assert.ok(existsSync(join(stateRoot, 'installations', `${probed.record.key}.json`)));
  assert.equal(cachedInstallation(stateRoot, probed.record.candidate).key, probed.record.key);
  const calls = parseNdjson(readFileSync(join(base, 'record', 'calls.ndjson'), 'utf8'));
  assert.ok(calls.every((call) => call.kind !== 'help' || (call.hold === 'true' && call.delegated === '1')));
  assert.ok(statSync(binary).isFile());
});
