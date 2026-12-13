// SPDX-License-Identifier: Apache-2.0
/** @file Checks the conflict attribution: K6 against cut census names, notices for every unrefined fact and the legacy workspace folders of the inheritance record. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { attribute, ruleFiles } from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { LISTED_PATHS, inventory } from '../plugins/agy/scripts/lib/agy-inventory.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { attributeRun } from '../plugins/agy/scripts/lib/preflight.mjs';
import { census } from '../plugins/agy/scripts/lib/process.mjs';
import { makeTempDir } from './helpers.mjs';

const LONG_SERVER = 'mcp-server-filesystem-long';
const runFacts = { agyVersion: '1.5.25', denials: [], exit: { code: null, signal: 'SIGINT' }, resultStatus: null };
const record = (servers) => ({
  settings: { fileLabel: '~/.gemini/antigravity-cli/settings.json', permissions: {} },
  parts: [{ part: 'mcpServers', scope: 'workspace', fileLabel: './.agents/mcp_config.json', linked: false, entries: servers }],
});
const stdio = (name, command) => ({ name, transport: 'stdio', command });
const startupStop = (commands) => ({ stop: { trigger: 'startup', phase: 'after_prompt' }, earlyProcesses: commands.map((command) => ({ origin: 'early', identity: { pid: 1, startedAt: 's', command } })) });
const k6Names = (servers, commands, platform) =>
  attribute(runFacts, record(servers), { profile: 'review-read-only' }, { supervision: startupStop(commands), platform })
    .filter((fact) => fact.id === 'K6')
    .flatMap((fact) => fact.names);

test('M6#7: a census name cut to the platform maximum matches the longer executable name of a stdio server', () => {
  const servers = [stdio('fs', `/opt/bin/${LONG_SERVER}`)];
  assert.deepEqual(k6Names(servers, [LONG_SERVER.slice(0, 16)], 'darwin'), ['fs'], 'macOS cuts the accounting name to 16 bytes');
  assert.deepEqual(k6Names(servers, [LONG_SERVER.slice(0, 15)], 'linux'), ['fs'], 'Linux cuts the command name to 15 bytes');
  assert.deepEqual(k6Names(servers, [LONG_SERVER.slice(0, 15)], 'darwin'), [], 'a shorter macOS name is whole, so it must match exactly');
  assert.deepEqual(k6Names(servers, [LONG_SERVER.slice(0, 16)], 'win32'), [], 'Windows names are not cut');
  assert.deepEqual(k6Names(servers, ['mcp-server-other'], 'darwin'), [], 'another name of the maximum length does not match');
  assert.deepEqual(k6Names([stdio('short', 'slow-mcp')], ['slow-mcp'], 'darwin'), ['short'], 'a short name still matches exactly');
  assert.deepEqual(k6Names(servers, [LONG_SERVER.slice(0, 16)], undefined), [], 'without a census platform only whole names match');
});

test('M6#7: K6 names a server whose executable name is longer than the census name, with a real process census', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = makeTempDir(t);
  const executable = join(dir, LONG_SERVER);
  copyFileSync('/bin/sleep', executable);
  const child = spawn(executable, ['20'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const entry = (await census(process.platform)).entries.find((candidate) => candidate.identity.pid === child.pid);
  assert.ok(entry, 'the census lists the server process');
  assert.ok(entry.identity.command.length < LONG_SERVER.length, `the census name is cut: ${entry.identity.command}`);
  const supervision = { stop: { trigger: 'startup', phase: 'after_prompt' }, earlyProcesses: [{ origin: 'early', identity: entry.identity }] };
  const facts = attribute(runFacts, record([stdio('fs', executable)]), { profile: 'review-read-only' }, { supervision, platform: process.platform });
  assert.deepEqual(facts.filter((fact) => fact.id === 'K6').map((fact) => fact.names), [['fs']]);
});

test('M6#7: the run attribution of the worker passes the census platform, so a cut census name names the server', { skip: !['darwin', 'linux'].includes(process.platform) }, () => {
  const cut = process.platform === 'darwin' ? 16 : 15;
  const preflightResult = { record: record([stdio('fs', `/opt/bin/${LONG_SERVER}`)]) };
  const { runConflicts } = attributeRun(runFacts, preflightResult, { profile: 'review-read-only', cwd: '/work/repo' }, { supervision: startupStop([LONG_SERVER.slice(0, cut)]) });
  assert.deepEqual(runConflicts.filter((fact) => fact.id === 'K6').flatMap((fact) => fact.names), ['fs']);
});

const conflictFact = (id, fields) => ({ id, fileLabel: null, confidence: 'candidate', failureClass: 'inherited_config_conflict', value: null, names: [], ...fields });
const preflight = { refused: false, conflicts: [], record: { digest: 'd', settings: {}, parts: [] }, userLists: { deny: [] }, transport: 'print', reasons: [], pinned: null };
const run = (overrides) => ({
  exit: { code: 0, signal: null, spawnError: null },
  resultStatus: 'success',
  finishedReason: null,
  structuredOutput: { verdict: 'ok' },
  response: 'ok',
  denials: [],
  agyError: null,
  promptSent: true,
  pluginStop: null,
  ...overrides,
});
const classify = (kind, runFacts, runConflicts, supervisionFacts = null) =>
  classifyJob({
    kind,
    request: { kind, profile: kind === 'task' ? 'task-write' : 'review-read-only' },
    runFacts,
    supervisionFacts,
    jobFacts: { cancelRequested: false, preflight, runConflicts },
    expectation: { schema: null },
  });
const conflictNotices = (classified) => classified.notices.filter((notice) => notice.id === 'inherited_config_conflict').map((notice) => notice.params);

test('M6#8: a second K6 fact of another scope becomes a notice when the slot refines the first', () => {
  const user = conflictFact('K6', { part: 'mcpServers', scope: 'user', detection: 'startup stop', names: ['userfs'] });
  const workspace = conflictFact('K6', { part: 'mcpServers', scope: 'workspace', detection: 'startup stop', names: ['repofs'] });
  const decided = classify('review', run({ resultStatus: null, structuredOutput: null, response: '' }), [user, workspace], { stop: { trigger: 'startup', phase: 'after_prompt' } });
  assert.deepEqual([decided.slot, decided.outcome.failureClass, decided.outcome.part.scope], ['7:K6', 'inherited_config_conflict', 'user']);
  assert.deepEqual(conflictNotices(decided), [{ conflict: 'K6', part: 'mcpServers', scope: 'workspace', confidence: 'candidate' }]);
});

test('M6#8: a second K8 fact of another action kind becomes a notice when the slot refines the first', () => {
  const read = conflictFact('K8', { part: 'permissions.ask', scope: 'user', detection: 'denial', value: 'read_file' });
  const write = conflictFact('K8', { part: 'permissions.ask', scope: 'user', detection: 'denial', value: 'write_file' });
  const denied = run({ denials: [{ source: 'step', kind: 'approval_unavailable', stepIndex: 2, tool: 'read_file', text: 'denied' }] });
  const decided = classify('task', denied, [read, write]);
  assert.deepEqual([decided.slot, decided.outcome.part.value], ['9:K8', 'read_file']);
  assert.deepEqual(conflictNotices(decided), [{ conflict: 'K8', part: 'permissions.ask', scope: 'user', confidence: 'candidate', value: 'write_file' }]);
  assert.deepEqual(conflictNotices(classify('task', denied, [read, read])), [], 'a duplicate of the refined fact adds no notice');
});

const LEGACY_FOLDERS = ['.agent', '_agents', '_agent'];

test('M6#9: the workspace path list holds every .agents path under each legacy folder name as well', () => {
  const listed = new Map(LISTED_PATHS.workspace);
  const agents = LISTED_PATHS.workspace.filter(([path]) => path.startsWith('.agents/'));
  assert.ok(agents.length > 0);
  for (const folder of LEGACY_FOLDERS) {
    for (const [path, reading] of agents) assert.equal(listed.get(`${folder}/${path.slice('.agents/'.length)}`), reading, `${folder} ${path}`);
  }
});

test('M6#9: rule files in a legacy .agent/rules folder enter the inheritance record and the K9 rule-file count', (t) => {
  const base = makeTempDir(t);
  const home = join(base, 'home');
  const cwd = join(base, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(cwd, '.agent', 'rules'), { recursive: true });
  writeFileSync(join(cwd, '.agent', 'rules', 'legacy.md'), 'Always answer in French.\n');
  mkdirSync(join(cwd, '_agents'), { recursive: true });
  writeFileSync(join(cwd, '_agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { slow: { command: '/usr/local/bin/slow-mcp' } } }));
  const { record: found } = inventory('review', home, cwd);
  const legacyRules = found.parts.find((part) => part.fileLabel === './.agent/rules/');
  assert.deepEqual([legacyRules?.part, legacyRules?.scope, legacyRules?.counts?.entries], ['workspace rule', 'workspace', 1]);
  assert.equal(ruleFiles(found).count, 1);
  const legacyServers = found.parts.find((part) => part.fileLabel === './_agents/mcp_config.json');
  assert.deepEqual(legacyServers?.entries?.map((entry) => [entry.name, entry.command]), [['slow', 'slow-mcp']]);
});
