// SPDX-License-Identifier: Apache-2.0
/** @file Checks the read-only mode decision and its overlay, arguments and init contract across job kinds. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandModeForRules, decideCommandMode } from '../plugins/agy/scripts/lib/agy-command-mode.mjs';
import { confirm, overlay } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import { buildArgv } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { forAll, randomString } from './generators.mjs';

const pick = (random, values) => values[Math.floor(random() * values.length)];
const tempRoots = Object.freeze(['/var/scratch', '/tmp', '/private/tmp', '/private/var/folders', '/home/me/.cache/scratch']);
const cacheRoots = Object.freeze(['/home/me/.cache', '/home/me/Library/Caches']);

const segments = (path) => path.split('/').filter(Boolean);
const overlaps = (workspace, roots) => {
  const workspaceSegments = segments(workspace);
  return roots.some((root) => {
    const rootSegments = segments(root);
    const sharedLength = Math.min(workspaceSegments.length, rootSegments.length);
    return workspaceSegments.slice(0, sharedLength).every((segment, at) => segment === rootSegments[at]);
  });
};

test('the first unmet condition alone determines the command mode and reason', () => {
  forAll(5000, 1532, (random) => {
    const choose = (...values) => pick(random, values);
    const platform = choose('darwin', 'linux');
    const version = choose('1.5.25', '1.5.31', '1.5.32', '1.5.100', '1.6.0', '1.10.1', '2.0.0', `1.5.${25 + Math.floor(random() * 30)}`);
    const toolPermission = choose(null, 'request-review', 'always-proceed', 'proceed-in-sandbox');
    const root = choose(...tempRoots, ...cacheRoots, '/repo', '/private', '/home/me', '/home/me/Library');
    const workspace = root + choose('', '/repo', '2', '-other/sub', '/x/y');
    const readUrlDeny = random() < 0.35;
    const readUrlAsk = random() < 0.35;
    const unresolvedTemp = choose(false, true);
    const unresolvedCache = choose(false, true);
    const decision = decideCommandMode({
      platform, version, toolPermission, workspace, readUrlDeny, readUrlAsk,
      tempRoots: unresolvedTemp ? [null, ...tempRoots] : tempRoots,
      cacheRoots: unresolvedCache ? [null, ...cacheRoots] : cacheRoots,
    });
    const unmet = [
      [platform !== 'darwin', 'platform'],
      [/^1\.5\.(?:2[5-9]|3[01])$/.test(version), 'version'],
      [toolPermission !== 'proceed-in-sandbox', 'saved_mode'],
      [overlaps(workspace, tempRoots), 'location_temp'],
      [overlaps(workspace, cacheRoots), 'location_cache'],
      [unresolvedTemp || unresolvedCache, 'location_unresolved'],
      [readUrlDeny || readUrlAsk, 'read_url_rule'],
    ].find(([failed]) => failed);
    assert.deepEqual(decision, { commandMode: unmet ? 'denied' : 'sandboxed', commandModeReason: unmet?.[1] ?? null });
  });
});

const decideLocation = (workspace, tempRoots, cacheRoots) => decideCommandMode({
  platform: 'darwin', version: '1.5.32', toolPermission: 'proceed-in-sandbox', workspace, tempRoots, cacheRoots,
  readUrlDeny: false, readUrlAsk: false,
});

test('commands stay off unless the user saved proceed-in-sandbox, because the plugin adds no permission of its own', () => {
  const inputs = { platform: 'darwin', version: '1.6.2', workspace: '/work/repo', tempRoots: ['/tmp'], cacheRoots: [], readUrlDeny: false, readUrlAsk: false };
  for (const toolPermission of [null, undefined, '', 'request-review', 'always-proceed', 'strict', 'a-later-mode']) {
    assert.deepEqual(decideCommandMode({ ...inputs, toolPermission }), { commandMode: 'denied', commandModeReason: 'saved_mode' }, String(toolPermission));
  }
  assert.deepEqual(decideCommandMode({ ...inputs, toolPermission: 'proceed-in-sandbox' }), { commandMode: 'sandboxed', commandModeReason: null });
});

test('commands stay off when the workspace contains a cache root', () => {
  assert.deepEqual(decideLocation('/home/me', ['/tmp'], cacheRoots), { commandMode: 'denied', commandModeReason: 'location_cache' });
});

test('commands stay off when the workspace contains a temporary root', () => {
  const expected = { commandMode: 'denied', commandModeReason: 'location_temp' };
  assert.deepEqual(decideLocation('/work/repo', ['/work/repo/tmp'], ['/work/repo/cache']), expected);
  assert.deepEqual(decideLocation('/', ['/tmp'], []), expected);
  assert.deepEqual(decideLocation('/work/repo', ['/'], []), expected);
});

test('a shared path prefix leaves commands on unless a folder overlaps', () => {
  assert.deepEqual(decideLocation('/work/repo', ['/work/repo-tmp'], []), { commandMode: 'sandboxed', commandModeReason: null });
  assert.deepEqual(decideLocation('/work/repo', ['/work/repo-tmp'], ['/work/repo/cache']),
    { commandMode: 'denied', commandModeReason: 'location_cache' });
});

const fixed = (mode) => ['write_file(*)', ...(mode === 'denied' ? ['command(*)'] : []), 'mcp(*)', 'execute_url(*)', 'unsandboxed(*)'];

test('all user denies and asks survive in order, of the allow rules only the web reads, and no plugin command deny when sandboxed', () => {
  forAll(1000, 3264, (random) => {
    const rule = () => pick(random, ['command(*)', 'read_url(*)', 'read_url(docs.example)', 'read_file(*)', 'write_file(*)', 'mcp(*)',
      randomString(random, 'abc_* ()\n\t😀\0', 40), String.fromCodePoint(Math.floor(random() * 0x110000))]);
    const list = () => Array.from({ length: Math.floor(random() * 14) }, rule);
    const lists = { allow: list(), ask: list(), deny: list() };
    for (const commandMode of ['denied', 'sandboxed']) {
      for (const name of ['task-read-only', 'review-read-only']) {
        const { permissions } = overlay(name, lists, { commandMode });
        assert.deepEqual(permissions, { allow: [...new Set(lists.allow)].filter((one) => one.startsWith('read_url(')), ask: [], deny: [...new Set([...fixed(commandMode), ...lists.deny, ...lists.ask])] });
        assert.equal(permissions.deny.includes('command(*)'), commandMode === 'denied' || [...lists.deny, ...lists.ask].includes('command(*)'));
      }
    }
  });
});

for (const variant of ['review', 'adversarial-review', 'gate', 'task']) {
  for (const version of ['1.5.31', '1.5.32']) {
    for (const commandMode of ['denied', 'sandboxed']) {
      test(`${variant} ${version} honors selected ${commandMode} in overlay, argv and init`, () => {
        const task = variant === 'task';
        const profile = task ? 'task-read-only' : 'review-read-only';
        const kind = variant === 'adversarial-review' ? 'review' : variant;
        const spec = { kind, variant, addDirs: [], permissionProfile: profile, commandMode, effort: 'high', spawn: { version } };
        const sandbox = commandMode === 'sandboxed';
        const permissionMode = sandbox ? 'proceed-in-sandbox' : 'request-review';
        assert.deepEqual(overlay(profile, {}, spec), {
          agentMode: '', toolPermission: permissionMode, allowNonWorkspaceAccess: false,
          permissions: { allow: [], ask: [], deny: fixed(commandMode) },
        });
        const argv = buildArgv(spec);
        assert.deepEqual(argv.slice(argv.indexOf('--disable-slash-commands') + 1, argv.indexOf('--print-timeout')),
          [...(sandbox ? ['--sandbox'] : []), ...(task ? ['--effort', 'high'] : [])]);
        for (const reported of ['always-proceed', 'strict', 'request-review', 'proceed-in-sandbox', 'unknown']) {
          const expected = reported === permissionMode || (!sandbox && ['always-proceed', 'proceed-in-sandbox'].includes(reported));
          const verdict = confirm({ profile, commandMode }, null, { permissionMode: reported, schemaAccepted: !task }, { ...spec, commandMode: sandbox ? 'denied' : 'sandboxed' });
          assert.equal(verdict.ok, expected);
          if (!expected) assert.deepEqual(verdict.problems, [{ fact: 'init.permission_mode', expected: permissionMode, found: reported }]);
          assert.equal(verdict.savedPermission, ['strict', 'always-proceed', 'proceed-in-sandbox'].includes(reported) && reported !== permissionMode ? reported : null);
        }
      });
    }
  }
}

test('only a read_url deny or ask in an effective scope restricts sandboxed commands', () => {
  forAll(5000, 421532, (random) => {
    const list = (make, max) => Array.from({ length: Math.floor(random() * (max + 1)) }, make);
    const scopes = list(() => {
      const scope = pick(random, ['shared', 'global', 'project', randomString(random, 'scope xyz', 25)]);
      const rules = list(() => {
        const kind = pick(random, ['allow', 'ask', 'deny']);
        const action = pick(random, ['read_url', 'read_url_content', 'read_file', 'command', 'execute_url', 'custom', 'READ_URL', 'other']);
        const target = pick(random, ['*', 'read_url(*)', randomString(random, '🚀a()_ *\n\t\0/', 60)]);
        const rule = pick(random, [`${action}(${target})`, ` \t${action}(${target})\n`, `${action} (${target})`, action, `${action}(${target})extra`]);
        return { scope, kind, rule };
      }, 8);
      return rules;
    }, 6);
    const restricted = scopes.some((entries) => entries.some(({ kind, rule }) =>
      kind !== 'allow' && rule.trim().startsWith('read_url(') && rule.trim().endsWith(')')));
    const decision = commandModeForRules(scopes.flat());
    assert.ok(Object.isFrozen(decision));
    assert.deepEqual(decision, restricted
      ? { commandMode: 'denied', commandModeReason: 'read_url_rule' }
      : { commandMode: 'sandboxed', commandModeReason: null });
  });
});
