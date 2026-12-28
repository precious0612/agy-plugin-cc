// SPDX-License-Identifier: Apache-2.0
/** @file Checks which places of a project the user's own rules of agy close, and what the folder of agy for one conversation holds before a run. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { openHome } from '../plugins/agy/scripts/lib/agy-home.mjs';
import { agentOf, isForeign, isSupported, placesFor, rulesFault, runArgs, settingsFor } from '../plugins/agy/scripts/lib/run-rules.mjs';
import { closedToAgents } from '../plugins/agy/scripts/lib/user-rules.mjs';
import { isClosedBy } from '../plugins/agy/scripts/lib/view-rule.mjs';
import { forAll } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';
import { signInAt } from './run-stage.mjs';

const homeWith = (t, permissions) => {
  const home = makeTempDir(t);
  const folder = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ permissions }));
  return home;
};

test('without settings, or with rules about other things, nothing is closed', (t) => {
  const home = makeTempDir(t);
  assert.deepEqual(closedToAgents(home, '/w/project'), { ok: true, closed: [] });
  const rules = ['read_url(*)', 'command(*)', 'write_file(*)', 'read_file(/w/other)', 'read_file(/w/project-two/a)', 'read_file(../beside)', ' custom ( x ) '];
  assert.deepEqual(closedToAgents(homeWith(t, { deny: rules, ask: rules, allow: ['read_file(secret)'] }), '/w/project'), { ok: true, closed: [] });
  writeFileSync(join(home, '.gemini'), 'a file in the place of the folder');
  assert.deepEqual(closedToAgents(home, '/w/project'), { ok: true, closed: [] });
});

test('settings that cannot be read are never taken for settings without rules', { skip: process.getuid?.() === 0 }, (t) => {
  const home = homeWith(t, {});
  const path = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  chmodSync(path, 0);
  assert.equal(closedToAgents(home, '/w').code, 'limit_unknown');
  chmodSync(path, 0o600);
  writeFileSync(path, JSON.stringify({ permissions: {}, note: 'x'.repeat(1024 * 1024) }));
  assert.equal(closedToAgents(home, '/w').code, 'limit_unknown', 'a file beyond the size is not read in part');
});

test('a rule closes exactly the file or folder that it names, by whichever way and in whichever spelling', (t) => {
  const base = makeTempDir(t);
  const project = join(base, 'Project');
  for (const folder of ['a/b', 'c']) mkdirSync(join(project, folder), { recursive: true });
  const alias = join(base, 'alias');
  symlinkSync(project, alias);
  // The reference: a path is closed when it is the named place or lies below it.
  const forms = {
    absolute: (place) => `${project}/${place}`, 'absolute with a slash': (place) => `${project}/${place}/`, 'through a link': (place) => `${alias}/${place}`, relative: (place) => place,
    'with a dot': (place) => `./${place}`, 'with a detour': (place) => `${project}/x/../${place}`, capitals: (place) => place.toUpperCase(), 'in the home folder': (place) => `~/Project/${place}`,
  };
  const places = ['a', 'a/b', 'a/b/c.txt', 'c', 'c/d', 'ab', 'a b (1)', 'é'];
  const paths = [...places, 'a/', 'a/b/', 'abc', 'a/bc', 'c/d/e', 'A/B', 'e\u0301/x', 'other'];
  // The home folder of the user is where the project lies, so that a tilde leads there.
  mkdirSync(join(base, '.gemini', 'antigravity-cli'), { recursive: true });
  forAll(200, 4_300, (random) => {
    const pick = (list) => list[Math.floor(random() * list.length)];
    const chosen = Array.from({ length: 1 + Math.floor(random() * 3) }, () => [pick(Object.keys(forms)), pick(places)]);
    const rules = chosen.map(([form, place]) => `read_file(${forms[form](place)})`);
    writeFileSync(join(base, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ permissions: { [pick(['deny', 'ask'])]: rules } }));
    const answer = closedToAgents(base, pick([project, alias]));
    assert.equal(answer.ok, true, rules.join(' '));
    const isClosed = isClosedBy(answer.closed);
    const plain = (path) => path.normalize('NFC').toLowerCase().replace(/\/$/, '');
    for (const path of paths) assert.equal(isClosed(path), chosen.some(([, place]) => plain(path) === plain(place) || plain(path).startsWith(`${plain(place)}/`)), `${path} under ${rules.join(' ')}`);
  });
});

const AGENT = Object.freeze({ name: 'agy-plugin-1', text: 'the instructions\n' });
const stateAt = (base) => ({ folder: join(base, 'state') });

test('each conversation has a folder of its own, with nothing but what the plugin wrote and a link to the one sign-in', (t) => {
  const base = makeTempDir(t);
  const token = signInAt(base);
  const [one, two] = ['one', 'two'].map((key) => openHome(stateAt(base), key, AGENT).home);
  assert.notEqual(one.folder, two.folder);
  assert.deepEqual([one.signIn, posix.dirname(one.folder)], [token, join(base, 'agy', 'tasks')]);
  for (const path of [one.folder, ...one.work, ...one.setup]) assert.deepEqual([lstatSync(path).isDirectory(), lstatSync(path).mode & 0o777], [true, 0o700], path);
  assert.deepEqual(readdirSync(one.folder, { recursive: true }).map(String).filter((name) => !lstatSync(join(one.folder, name)).isDirectory()).sort(), ['antigravity-cli/antigravity-oauth-token-unified', 'antigravity-cli/settings.json', 'config/agents/agy-plugin-1.md', 'config/hooks.json', 'config/mcp_config.json']);
  assert.equal(readlinkSync(join(one.folder, 'antigravity-cli', 'antigravity-oauth-token-unified')), token);
});

test('what decides about the rights is written anew before each run, and a conversation stays', (t) => {
  const base = makeTempDir(t);
  signInAt(base);
  const { home } = openHome(stateAt(base), 'one', AGENT);
  const [hooks, link, conversation] = ['config/hooks.json', 'antigravity-cli/antigravity-oauth-token-unified', 'antigravity-cli/conversations/c.db'].map((name) => join(home.folder, name));
  writeFileSync(hooks, '{"PreInvocation":[{}]}');
  writeFileSync(conversation, 'kept');
  renameSync(link, `${link}.old`);
  writeFileSync(link, 'a copy of a sign-in');
  assert.deepEqual(openHome(stateAt(base), 'one', { ...AGENT, name: 'agy-plugin-2' }).home, home);
  assert.deepEqual([readFileSync(hooks, 'utf8'), lstatSync(link).isSymbolicLink(), readFileSync(conversation, 'utf8')], ['{}\n', true, 'kept']);
  assert.deepEqual(readdirSync(join(home.folder, 'config', 'agents')).sort(), ['agy-plugin-1.md', 'agy-plugin-2.md']);
});

test('whatever agy left in the place of a file of the plugin is replaced, and nothing that it leads to is touched', (t) => {
  const base = makeTempDir(t);
  signInAt(base);
  const outside = join(base, 'outside.txt');
  writeFileSync(outside, 'of the user');
  const { home } = openHome(stateAt(base), 'one', AGENT);
  const [hooks, connectors, next, settings] = ['config/hooks.json', 'config/mcp_config.json', 'config/agents/agy-plugin-2.md', 'antigravity-cli/settings.json'].map((name) => join(home.folder, name));
  const signIn = join(home.folder, 'antigravity-cli', 'antigravity-oauth-token-unified');
  for (const path of [hooks, connectors, settings, signIn]) rmSync(path);
  symlinkSync(outside, hooks);
  symlinkSync(outside, signIn);
  assert.equal(spawnSync('mkfifo', [connectors]).status, 0);
  linkSync(outside, next);
  mkdirSync(join(settings, 'folder'), { recursive: true });
  assert.equal(openHome(stateAt(base), 'one', { name: 'agy-plugin-2', text: 'new' }).ok, true);
  assert.deepEqual([hooks, connectors, next, settings].map((path) => [lstatSync(path).isFile(), lstatSync(path).nlink, readFileSync(path, 'utf8')]), [[true, 1, '{}\n'], [true, 1, '{"mcpServers":{}}\n'], [true, 1, 'new'], [true, 1, '{}\n']]);
  assert.deepEqual([readlinkSync(signIn), readFileSync(outside, 'utf8')], [home.signIn, 'of the user']);
});

test('a rule of the run holds only when agy lists it as denied, and for every project', () => {
  const settings = settingsFor(['/agy/home']);
  const { deny } = settings.permissions;
  const faultOf = (...permissions) => rulesFault(JSON.stringify({ status: 'SUCCESS', num_turns: 0, conversation_id: '', command: { data: { permissions } } }), settings);
  assert.equal(faultOf({ scope: 'global', deny }), null);
  for (const rule of deny) {
    const others = deny.filter((one) => one !== rule);
    // Only some accounts know this one, and the agent has no tool for it.
    const expected = rule === 'unsandboxed(*)' ? null : 'a deny rule of the task does not hold';
    assert.equal(faultOf({ scope: 'global', deny: others, ask: [rule] }), expected, `only asked: ${rule}`);
    assert.equal(faultOf({ scope: 'project', deny: [rule] }, { scope: 'global', deny: others }), expected, `only for one project: ${rule}`);
  }
});

test('a task that may write gets one allow rule for each approved place, and agy must list exactly these', () => {
  const places = placesFor('/w/run-1/files', ['src/', 'README.md']);
  assert.deepEqual([places, placesFor('/w/run-1/files', ['./']), placesFor('/w', [])], [['/w/run-1/files/project/src', '/w/run-1/files/project/README.md'], ['/w/run-1/files/project'], []]);
  const settings = settingsFor(['/agy/home'], places);
  const { allow, ask, deny } = settings.permissions;
  assert.deepEqual([allow, ask, deny.includes('write_file(*)'), deny.includes('read_file(/agy/home)')], [places.map((path) => `write_file(${path})`), [], false, true]);
  assert.deepEqual(settingsFor(['/agy/home']).permissions.deny.filter((rule) => !deny.includes(rule)), ['write_file(*)'], 'nothing else is open');
  const faultOf = (listed) => rulesFault(JSON.stringify({ status: 'SUCCESS', num_turns: 0, conversation_id: '', command: { data: { permissions: [{ scope: 'global', deny, ...listed }] } } }), settings);
  assert.deepEqual([{ allow }, { allow: allow.slice(1) }, {}, { allow: [...allow, 'write_file(*)'] }].map(faultOf), [null, 'an allow rule of the task does not hold', 'an allow rule of the task does not hold', 'a rule allows more than the task may do']);
  const { text } = agentOf({ conversation: 1, files: '/w/run-1/files', hasProject: true, hasContext: false, write: ['src/', 'README.md'] });
  assert.match(text, /^tools: \[read_file, edit_file, write_file\]$/m);
  assert.ok(text.includes('You may change and add files in it only here: /w/run-1/files/project/src, /w/run-1/files/project/README.md.'));
});

test('the agent of a run brings nothing of its own, of the user or of the project, and agy knows every option', () => {
  const { name, text } = agentOf({ conversation: 3, files: '/run/files', hasProject: false, hasContext: false });
  const [, header] = text.split('---\n');
  const fields = Object.fromEntries(header.trim().split('\n').map((line) => line.split(': ')));
  assert.deepEqual([name, fields], ['agy-plugin-3', { name, description: 'Runs one task with the rights that it was granted', mainAgent: 'true', subagent: 'false', excludeDefaultComponents: 'true', inheritCustomizations: 'false', inheritMcp: 'false', tools: '[read_file]' }]);
  assert.deepEqual(['1.6.0', '1.6.1', '1.10.0'].map(isSupported), [false, true, true]);
});

test('a conversation may try a name that it remembers from an earlier attempt, and nothing else outside of its folder', () => {
  const run = { version: '1.6.4', files: '/w/run-3/files', earlier: ['/w/run-1/files'], tools: ['read_file'] };
  const isForeignAt = (Path, toolName = 'read_file') => isForeign({ kind: 'step', stepType: 'tool', toolName, parameters: { Path } }, run);
  for (const path of ['/w/run-3/files/project/a', 'project/a', 'file:///w/run-1/files/project/a', '/w/run-1/files/list.txt', '../../run-1/files/a']) assert.equal(isForeignAt(path), false, path);
  for (const path of ['/w/run-2/files/a', '/w/run-1/settings/run.json', '/w/run-1/files/../out', '/w/run-1/filesystem', '/w', '~/a']) assert.equal(isForeignAt(path), true, path);
  assert.equal(isForeignAt('/w/run-1/files/a', 'write_file'), true);
});

test('only what a caller chose becomes an option of agy, each with exactly one value', () => {
  const fixed = { home: '/h', settings: '/s', log: '/l', agent: 'a', printTimeout: '1m' };
  const added = (chosen) => runArgs({ ...fixed, chosen }).slice(runArgs({ ...fixed, chosen: {} }).length);
  assert.deepEqual(added({ model: undefined, schema: null, conversation: null }), []);
  assert.deepEqual(added({ conversation: 'c', schema: '/x', model: 'm', effort: 'low' }), ['--model', 'm', '--effort', 'low', '--json-schema', '/x', '--conversation', 'c']);
});

test('without a sign-in no folder is made, and one that others can enter is refused', (t) => {
  const base = makeTempDir(t);
  assert.equal(openHome(stateAt(base), 'one', AGENT).code, 'sign_in_needed');
  assert.deepEqual(readdirSync(base), []);
  signInAt(base);
  mkdirSync(join(base, 'agy', 'tasks'), { mode: 0o755 });
  chmodSync(join(base, 'agy', 'tasks'), 0o755);
  assert.equal(openHome(stateAt(base), 'one', AGENT).code, 'agy_folder_unavailable');
});
