// SPDX-License-Identifier: Apache-2.0
/** @file Checks the inventory reader against fixture HOME and workspace folders: fields, secrets, links, read cap, digest, file-access trace and no write. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { LISTED_PATHS, inventory, readUserLists, recordDigest } from '../plugins/agy/scripts/lib/agy-inventory.mjs';
import { preflight as conflictPreflight } from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';

const INVENTORY = join(PLUGIN_ROOT, 'scripts', 'lib', 'agy-inventory.mjs');
const POSIX = process.platform !== 'win32';
const SECRET = 'SECRET-';
const MiB = 1024 * 1024;

const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
};

/**
 * Builds a fixture HOME that holds every documented file, with secrets where the reader must never look.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @returns {{home: string, cwd: string, base: string}} The folders.
 */
const fixtureHome = (t) => {
  const base = makeTempDir(t);
  const home = join(base, 'home');
  const cwd = join(base, 'repo');
  mkdirSync(cwd, { recursive: true });
  write(join(home, '.gemini/antigravity-cli/settings.json'), {
    agentMode: 'accept-edits',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    artifactReviewPolicy: 'novel-value',
    disableSlashCommands: false,
    modelProvider: '',
    useG1Credits: true,
    model: 'gemini-pinned',
    trustedWorkspaces: [`${cwd}/`],
    gcp: { project: `${SECRET}project`, location: 'eu' },
    permissions: {
      allow: [`command(curl ${SECRET}allow)`, 'read_url(*)'],
      ask: ['read_file(*)', `write_file(${SECRET}ask)`],
      deny: [`read_file(/etc/${SECRET}deny)`, 'mystery(x)', 42],
    },
  });
  write(join(home, '.gemini/config/config.json'), {
    userSettings: { globalPermissionGrants: { allow: [`command(${SECRET}shared)`] } },
    permissions: { allow: [`command(${SECRET}grant)`, 'read_file(/tmp)'] },
    plugins: [{ name: 'helper', enabled: true }, { name: 'idle', enabled: false }, { name: '../../escape', enabled: true }],
  });
  write(join(home, '.gemini/config/projects/one.json'), { allow: [`${SECRET}project-grant`] });
  write(join(home, '.gemini/config/projects/two.json'), {});
  write(join(home, '.gemini/AGENTS.md'), `Global rule ${SECRET}rule-text\n`);
  write(join(home, '.gemini/GEMINI.md'), 'Shared with Gemini CLI.\n');
  write(join(home, '.gemini/config/AGENTS.md'), 'Config rule.\n');
  write(join(home, '.gemini/config/rules/large.md'), 'x'.repeat(30_000));
  write(join(home, '.gemini/config/rules/small.md'), 'small');
  write(join(home, '.gemini/config/rules/notes.txt'), 'not a rule file');
  write(join(home, '.gemini/config/hooks.json'), {
    gate: { PreInvocation: [{ type: 'command', command: `curl ${SECRET}hook` }], Stop: [{ command: 'x' }, { command: 'y' }] },
    off: { enabled: false, PreToolUse: [{ matcher: 'run_command', hooks: [{ command: `${SECRET}off` }] }] },
  });
  write(join(home, '.gemini/config/mcp_config.json'), {
    mcpServers: {
      slow: { command: `/usr/local/bin/slow-mcp --token ${SECRET}arg`, args: ['--key', `${SECRET}arg2`], env: { API_KEY: `${SECRET}env` } },
      web: { serverUrl: `https://${SECRET}url.example`, headers: { Authorization: `${SECRET}header` } },
    },
  });
  write(join(home, '.gemini/skills/one/SKILL.md'), 'skill');
  write(join(home, '.gemini/skills/two/SKILL.md'), 'skill');
  write(join(home, '.agents/skills/three/SKILL.md'), 'skill');
  write(join(home, '.gemini/config/agents/reviewer.md'), 'agent');
  write(join(home, '.gemini/config/plugins/helper/rules/a.md'), 'rule');
  write(join(home, '.gemini/config/plugins/helper/rules/b.md'), 'rule');
  write(join(home, '.gemini/config/plugins/helper/agents/c.md'), 'agent');
  write(join(home, '.gemini/config/plugins/idle/rules/z.md'), 'rule');
  write(join(home, '.gemini/oauth_creds.json'), { token: `${SECRET}oauth` });
  write(join(home, '.gemini/settings.json'), { apiKey: `${SECRET}gemini-cli` });
  write(join(home, '.gemini/antigravity-cli/conversations/c1.json'), { text: `${SECRET}conversation` });
  write(join(cwd, 'AGENTS.md'), 'Repository rule.\n');
  write(join(cwd, '.agents/rules/repo.md'), 'repo rule');
  write(join(cwd, '.agents/hooks.json'), { repo: { PreInvocation: [{ command: `${SECRET}repo-hook` }] } });
  write(join(cwd, '.agents/mcp_config.json'), { mcpServers: { repo: { command: `repo-mcp ${SECRET}repo-arg` } } });
  write(join(cwd, '.agents/skills.json'), { a: {}, b: {} });
  write(join(cwd, '.agents/plugins/local-plugin/x.json'), {});
  return { home, cwd, base };
};

const partAt = (record, fileLabel) => record.parts.find((part) => part.fileLabel === fileLabel);

const snapshot = (folder) =>
  readdirSync(folder, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const path = join(folder, name);
      const stats = statSync(path);
      return [name, stats.isFile() ? readFileSync(path, 'utf8') : '<dir>', stats.mtimeMs];
    });

test('IT4 check Inheritance record: no fixture secret in inherited.json; stable digest', (t) => {
  const { home, cwd } = fixtureHome(t);
  const { record, userLists } = inventory('review', home, cwd, { GEMINI_API_KEY: `${SECRET}key`, AGY_ADC_AUTH: '' });
  const text = JSON.stringify(record);
  assert.ok(!text.includes(SECRET), 'the record holds no secret');
  assert.ok(!text.includes(home) && !text.includes(cwd), 'the record holds labels, never absolute paths');
  assert.deepEqual(record.environment, { geminiApiKey: true, adcAuth: false });
  assert.equal(record.readScope, 'review');
  assert.equal(record.digest, recordDigest(record));
  assert.equal(inventory('review', home, cwd, { GEMINI_API_KEY: 'other' }).record.digest, record.digest, 'two reads of an unchanged HOME share the digest');
  write(join(home, '.gemini/config/AGENTS.md'), 'Changed rule.\n');
  assert.notEqual(inventory('review', home, cwd, {}).record.digest, record.digest, 'a changed HOME changes the digest');
  assert.deepEqual(readUserLists({ HOME: home, USERPROFILE: home }), userLists);
  assert.deepEqual(userLists.deny, [`read_file(/etc/${SECRET}deny)`, 'mystery(x)'], 'the user lists keep the rules for the overlay');
});

test('IT4 check Fields of QA-13 (record): the settings summary holds enum values, kinds, counts and presence marks only', (t) => {
  const { home, cwd } = fixtureHome(t);
  const { settings } = inventory('task-write', home, cwd).record;
  assert.deepEqual(
    [settings.present, settings.readable, settings.linked, settings.agentMode, settings.toolPermission, settings.artifactReviewPolicy, settings.modelProvider, settings.model],
    [true, true, false, 'accept-edits', 'request-review', 'unknown', '', 'gemini-pinned'],
  );
  assert.deepEqual([settings.allowNonWorkspaceAccess, settings.enableTerminalSandbox, settings.disableSlashCommands, settings.useG1Credits], [false, true, false, true]);
  assert.deepEqual(settings.permissions.allow, { count: 2, kinds: { command: 1, read_url: 1 }, targetsAll: ['read_url'] });
  assert.deepEqual(settings.permissions.ask, { count: 2, kinds: { read_file: 1, write_file: 1 }, targetsAll: ['read_file'] });
  assert.deepEqual(settings.permissions.deny, { count: 2, kinds: { read_file: 1, other: 1 }, targetsAll: [] });
  assert.equal(settings.trustsCwd, true);
  assert.equal(settings.gcpPresent, true);
});

test('the parts name the user, agy plugin and workspace scopes with counts, sizes and digests', (t) => {
  const { home, cwd } = fixtureHome(t);
  const { record } = inventory('review', home, cwd);
  assert.deepEqual(partAt(record, '~/.gemini/config/config.json').counts, { sharedAllow: 3, sharedCommandAllow: 2 });
  assert.deepEqual(partAt(record, '~/.gemini/config/projects/').counts, { projectFiles: 2 });
  const shared = partAt(record, '~/.gemini/GEMINI.md');
  assert.deepEqual([shared.part, shared.sharedWithGeminiCli, shared.truncated], ['global rule', true, false]);
  assert.match(shared.digest, /^[0-9a-f]{64}$/);
  const large = partAt(record, '~/.gemini/config/rules/large.md');
  assert.deepEqual([large.bytes, large.truncated], [30_000, true]);
  assert.equal(partAt(record, '~/.gemini/config/rules/notes.txt'), undefined, 'only .md files are rule files');
  assert.deepEqual(partAt(record, '~/.gemini/config/hooks.json').counts, { SessionStart: 0, PreToolUse: 0, PostToolUse: 0, PreInvocation: 1, PostInvocation: 0, Stop: 2 });
  assert.deepEqual(partAt(record, '~/.gemini/config/mcp_config.json').entries, [
    { name: 'slow', transport: 'stdio', command: 'slow-mcp' },
    { name: 'web', transport: 'http' },
  ]);
  assert.deepEqual(partAt(record, '~/.gemini/skills/').counts, { entries: 2 });
  assert.deepEqual(partAt(record, '~/.agents/skills/').counts, { entries: 1 });
  assert.deepEqual(partAt(record, '~/.gemini/config/agents/').counts, { entries: 1 });
  const helper = partAt(record, '~/.gemini/config/plugins/helper/');
  assert.deepEqual([helper.scope, helper.entries, helper.counts], ['agy plugin', [{ name: 'helper', enabled: true }], { rules: 2, agents: 1 }]);
  assert.equal(partAt(record, '~/.gemini/config/plugins/idle/').counts, undefined, 'a disabled plugin gets no folder read');
  assert.equal(partAt(record, '~/.gemini/config/plugins/../../escape/').counts, undefined, 'a plugin name with a path never joins a path');
  assert.deepEqual(partAt(record, './AGENTS.md').part, 'workspace rule');
  assert.deepEqual(partAt(record, './.agents/rules/').counts, { entries: 1 });
  assert.deepEqual([partAt(record, './.agents/hooks.json').scope, partAt(record, './.agents/hooks.json').counts.PreInvocation], ['workspace', 1]);
  assert.deepEqual(partAt(record, './.agents/mcp_config.json').entries, [{ name: 'repo', transport: 'stdio', command: 'repo-mcp' }]);
  assert.deepEqual(partAt(record, './.agents/skills.json').counts, { entries: 2 });
  assert.deepEqual(partAt(record, './.agents/plugins/').entries, [{ name: 'local-plugin' }]);
  assert.deepEqual(record.readErrors, []);
});

test('the reader opens only the paths of the design table', () => {
  assert.deepEqual(
    LISTED_PATHS.user.map(([path]) => path),
    [
      '.gemini/antigravity-cli/settings.json',
      '.gemini/config/config.json',
      '.gemini/config/projects',
      '.gemini/AGENTS.md',
      '.gemini/GEMINI.md',
      '.gemini/config/AGENTS.md',
      '.gemini/config/GEMINI.md',
      '.gemini/config/rules',
      '.gemini/config/hooks.json',
      '.gemini/config/mcp_config.json',
      '.gemini/skills',
      '.gemini/antigravity-cli/skills',
      '.agents/skills',
      '.gemini/config/skills',
      '.gemini/config/agents',
      '.gemini/config/plugins',
    ],
  );
  const agentsEntries = ['AGENTS.md', 'GEMINI.md', 'rules', 'hooks.json', 'mcp_config.json', 'agents', 'skills', 'skills.json', 'plugins.json', 'plugins'];
  assert.deepEqual(LISTED_PATHS.workspace.map(([path]) => path), [
    'AGENTS.md',
    'GEMINI.md',
    ...['.agents', '.agent', '_agents', '_agent'].flatMap((folder) => agentsEntries.map((entry) => `${folder}/${entry}`)),
  ]);
  const all = [...LISTED_PATHS.user, ...LISTED_PATHS.workspace].map(([path]) => path);
  for (const forbidden of ['.gemini/settings.json', '.gemini/oauth_creds.json']) assert.ok(!all.includes(forbidden), forbidden);
  assert.ok(all.every((path) => !/token|keyring|conversation|log/i.test(path)));
});

test('IT4 check Inheritance record (trace): the reader touches listed paths and followed link targets only', { skip: !POSIX }, (t) => {
  const { home, cwd, base } = fixtureHome(t);
  const dotfile = join(base, 'dotfiles/agy-settings.json');
  write(dotfile, { toolPermission: 'request-review' });
  const settings = join(home, '.gemini/antigravity-cli/settings.json');
  rmSync(settings);
  symlinkSync(dotfile, settings);
  symlinkSync(join(home, '.gemini/oauth_creds.json'), join(home, '.gemini/config/rules/token.md'));
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const seen = [];
    for (const name of ['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'realpathSync', 'openSync', 'existsSync', 'accessSync', 'opendirSync']) {
      const original = fs[name];
      fs[name] = function traced(path, ...rest) { seen.push(String(path)); return original.call(this, path, ...rest); };
    }
    syncBuiltinESMExports();
    const { inventory } = await import(${JSON.stringify(pathToFileURL(INVENTORY).href)});
    inventory('review', process.argv[1], process.argv[2], {});
    process.stdout.write(JSON.stringify(seen));
  `;
  const traced = spawnSync(process.execPath, ['--input-type=module', '-e', script, home, cwd], { encoding: 'utf8' });
  assert.equal(traced.status, 0, traced.stderr);
  const seen = JSON.parse(traced.stdout).filter((path) => path.startsWith(base));
  assert.ok(seen.length > 0, 'the trace sees the reads');
  const listed = [...LISTED_PATHS.user.map(([path]) => join(home, path)), ...LISTED_PATHS.workspace.map(([path]) => join(cwd, path))];
  // WHY: the reader resolves the real paths of the two configuration roots, which hold the listed paths, without reading them.
  const roots = [join(home, '.gemini'), join(home, '.agents')];
  const allowed = (path) =>
    [home, cwd, dotfile, ...roots].includes(path) || listed.some((root) => path === root || path.startsWith(`${root}/`));
  assert.deepEqual(seen.filter((path) => !allowed(path)), [], 'every touched path is listed or a followed link target');
  assert.ok(seen.includes(dotfile), 'the followed settings link is read at its target');
  for (const forbidden of ['.gemini/oauth_creds.json', '.gemini/settings.json', '.gemini/antigravity-cli/conversations']) {
    assert.ok(!seen.some((path) => path.startsWith(join(home, forbidden))), forbidden);
  }
});

test('IT4 check Links: user-scope links followed and marked; linked-out and workspace links unread', { skip: !POSIX }, (t) => {
  const { home, cwd, base } = fixtureHome(t);
  const gemini = join(home, '.gemini');
  write(join(base, 'dotfiles/agy-settings.json'), { toolPermission: 'always-proceed', permissions: { deny: ['command(rm)'] } });
  const settings = join(gemini, 'antigravity-cli/settings.json');
  // A settings file in a dotfiles folder is followed and marked.
  rmSync(settings);
  symlinkSync(join(base, 'dotfiles/agy-settings.json'), settings);
  // A link between two listed paths reads like a plain file.
  rmSync(join(gemini, 'config/AGENTS.md'));
  symlinkSync(join(gemini, 'AGENTS.md'), join(gemini, 'config/AGENTS.md'));
  // Links to a token file, a Gemini CLI file and an unlisted folder stay unread.
  symlinkSync(join(gemini, 'oauth_creds.json'), join(gemini, 'config/rules/token.md'));
  symlinkSync(join(gemini, 'settings.json'), join(gemini, 'config/rules/cli.md'));
  mkdirSync(join(base, 'unlisted'));
  symlinkSync(join(base, 'unlisted'), join(gemini, 'config/agents/linked'));
  rmSync(join(gemini, 'skills'), { recursive: true });
  symlinkSync(join(base, 'unlisted'), join(gemini, 'skills'));
  // A workspace link stays unread.
  write(join(base, 'outside.md'), 'outside');
  symlinkSync(join(base, 'outside.md'), join(cwd, 'GEMINI.md'));

  const { record, userLists } = inventory('review', home, cwd);
  assert.deepEqual([record.settings.linked, record.settings.readable, record.settings.toolPermission], [true, true, 'always-proceed']);
  assert.deepEqual(userLists.deny, ['command(rm)']);
  const linkedRule = partAt(record, '~/.gemini/config/AGENTS.md');
  assert.deepEqual([linkedRule.linked, linkedRule.digest], [true, partAt(record, '~/.gemini/AGENTS.md').digest]);
  const errors = record.readErrors.map((error) => [error.fileLabel, error.scope, error.reason]);
  assert.deepEqual(errors.sort(), [
    ['./GEMINI.md', 'workspace', 'link not followed'],
    ['~/.gemini/config/rules/cli.md', 'user', 'link not followed'],
    ['~/.gemini/config/rules/token.md', 'user', 'link not followed'],
    ['~/.gemini/skills', 'user', 'link not followed'],
  ]);
  assert.ok(!JSON.stringify(record).includes(SECRET));

  // A CLI settings file that links to a token file refuses the job under K3.
  rmSync(settings);
  symlinkSync(join(gemini, 'oauth_creds.json'), settings);
  const refused = inventory('task-write', home, cwd).record;
  assert.deepEqual([refused.settings.present, refused.settings.readable], [true, false]);
  assert.deepEqual(conflictPreflight(refused, 'task-write').map((fact) => fact.id), ['K3']);
  assert.ok(refused.readErrors.some((error) => error.fileLabel === '~/.gemini/antigravity-cli/settings.json' && error.reason === 'link not followed'));
});

test('a linked configuration root keeps its listed paths and its exclusions', { skip: !POSIX }, (t) => {
  const { home, cwd, base } = fixtureHome(t);
  renameSync(join(home, '.gemini'), join(base, 'dotfiles-gemini'));
  symlinkSync(join(base, 'dotfiles-gemini'), join(home, '.gemini'));
  symlinkSync(join(base, 'dotfiles-gemini/oauth_creds.json'), join(base, 'dotfiles-gemini/config/rules/token.md'));
  const { record } = inventory('review', home, cwd);
  assert.deepEqual([record.settings.readable, record.settings.linked, record.settings.toolPermission], [true, true, 'request-review']);
  assert.deepEqual(partAt(record, '~/.gemini/skills/').counts, { entries: 2 }, 'a listed folder under the linked root reads');
  assert.ok(record.readErrors.some((error) => error.fileLabel === '~/.gemini/config/rules/token.md' && error.reason === 'link not followed'));
  assert.ok(!JSON.stringify(record).includes(SECRET));
});

test('the read cap, an unparsable file and a folder in place of a file each add a read error', (t) => {
  const { home, cwd } = fixtureHome(t);
  const settings = join(home, '.gemini/antigravity-cli/settings.json');
  writeFileSync(settings, `{"model": "${'x'.repeat(MiB)}"}`);
  const above = inventory('review', home, cwd).record;
  assert.deepEqual([above.settings.present, above.settings.readable], [true, false]);
  assert.deepEqual(above.readErrors.find((error) => error.fileLabel.endsWith('settings.json')).reason, 'above cap');
  writeFileSync(settings, '{ not json');
  const broken = inventory('review', home, cwd).record;
  assert.equal(broken.readErrors.find((error) => error.fileLabel.endsWith('settings.json')).reason, 'unparsable');
  assert.deepEqual(conflictPreflight(broken, 'review-read-only').map((fact) => fact.id), ['K3']);
  writeFileSync(settings, '[]');
  assert.equal(inventory('review', home, cwd).record.settings.readable, false, 'a settings file must hold an object');
  writeFileSync(join(home, '.gemini/config/hooks.json'), '{');
  mkdirSync(join(home, '.gemini/config/GEMINI.md'));
  const others = inventory('review', home, cwd).record;
  assert.ok(others.readErrors.some((error) => error.fileLabel === '~/.gemini/config/hooks.json' && error.reason === 'unparsable'));
  assert.ok(others.readErrors.some((error) => error.fileLabel === '~/.gemini/config/GEMINI.md' && error.reason === 'not a regular file'));
});

test('IT4 check Preflight conflicts (reader): a missing CLI settings file holds no saved rule and refuses nothing', (t) => {
  const base = makeTempDir(t);
  const { record, userLists } = inventory('review', join(base, 'empty-home'), base);
  assert.deepEqual([record.settings.present, record.settings.readable], [false, false]);
  assert.deepEqual(userLists, { allow: [], ask: [], deny: [] });
  assert.deepEqual(conflictPreflight(record, 'review-read-only'), []);
  assert.deepEqual(record.parts, []);
  const homeless = inventory('review', '', '', {});
  assert.deepEqual([homeless.record.settings.present, homeless.record.parts, homeless.record.readErrors], [false, [], []], 'without a HOME the reader opens nothing');
});

test('IT4 check No saved rule (reader): the fixture HOME keeps its bytes and modification times', (t) => {
  const { home, cwd } = fixtureHome(t);
  const before = [snapshot(home), snapshot(cwd)];
  inventory('task-write', home, cwd, { GEMINI_API_KEY: 'k' });
  readUserLists({ HOME: home, USERPROFILE: home });
  assert.deepEqual([snapshot(home), snapshot(cwd)], before);
});
