// SPDX-License-Identifier: Apache-2.0
/** @file Checks the transfer preview on a transcript file whose last line failed to parse, and the repository customization counts of the preview. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { preview } from '../plugins/agy/scripts/lib/transfer.mjs';
import { assistantLine, commandLine, encodeProject, fakeConfigDir, READER, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { FAKE_AGY, PLUGIN_ROOT, makeTempDir, runNode } from './helpers.mjs';

const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
const SESSION = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-12-13T10:00:00.000Z');
const BROKEN = '{"type":"user","mess';
const UNREADABLE_LINE = '1 transcript lines could not be read and are left out.';
const LAG_LINE = 'The last transcript line was incomplete, because Claude Code was still writing it.';

const PORTS = Object.freeze({
  readStartRecords: () => [],
  readChecked: READER.readChecked,
  prune: () => ({ removed: [], skipped: [] }),
  launch: () => {
    throw new Error('a preview never launches');
  },
});

const setup = (t) => {
  const base = makeTempDir(t);
  const config = fakeConfigDir(base);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  assert.ok(openRoot(config.stateRoot, { create: true }).ok);
  const call = (ports = {}) => ({
    stateRoot: config.stateRoot,
    sessionId: SESSION,
    workspace: { root: repo, key: 'repo-0000000000000000' },
    cwd: repo,
    env: { HOME: base },
    nowMs: NOW,
    ports: { ...PORTS, ...ports },
  });
  const writeRaw = (name, text) => {
    const dir = join(config.projectsDir, encodeProject(repo));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  return { base, config, repo, call, writeRaw };
};

const LINES = [userLine(1, 'Build the parser.'), assistantLine(2, 'Built.'), BROKEN];

test('a malformed last line that ends with a line break counts as unreadable in the preview, not as write lag', async (t) => {
  const { call, writeRaw } = setup(t);
  for (const lineBreak of ['\n', '\r\n']) {
    const source = writeRaw(`ended-${lineBreak.length}.jsonl`, LINES.map((line) => `${line}${lineBreak}`).join(''));
    const outcome = await preview(call({ loadDisclosure: async () => null }), { source, fresh: true });
    assert.equal(outcome.form, 'preview', JSON.stringify(outcome.error));
    const { counts } = outcome.record;
    assert.deepEqual([counts.unreadableLines, counts.lag], [1, false], JSON.stringify(lineBreak));
    assert.ok(counts.gapReport.includes(UNREADABLE_LINE));
    assert.ok(!counts.gapReport.includes(LAG_LINE));
  }
});

test('a malformed last line without a line break is write lag in the preview', async (t) => {
  const { call, writeRaw } = setup(t);
  const source = writeRaw('open.jsonl', LINES.join('\n'));
  const outcome = await preview(call({ loadDisclosure: async () => null }), { source, fresh: true });
  assert.equal(outcome.form, 'preview', JSON.stringify(outcome.error));
  const { counts } = outcome.record;
  assert.deepEqual([counts.unreadableLines, counts.lag], [0, true]);
  assert.ok(counts.gapReport.includes(LAG_LINE));
  assert.ok(!counts.gapReport.includes(UNREADABLE_LINE));
});

test('a preview passes the workspace root and the call environment to the load disclosure port', async (t) => {
  const { call, repo, writeRaw } = setup(t);
  const source = writeRaw('ports.jsonl', `${userLine(1, 'Hello.')}\n`);
  const seen = [];
  const counts = { hooksFiles: 1, mcpConfigFiles: 0, pluginManifests: 0, pluginFolders: 0, agentFiles: 0 };
  const outcome = await preview(call({ loadDisclosure: async (...args) => (seen.push(args), counts) }), { source, fresh: true });
  assert.deepEqual(outcome.record.loadDisclosure, counts);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], repo);
  assert.equal(seen[0][1].HOME, call().env.HOME);
});

test('the default load disclosure port gives null in a folder that is no git repository', async (t) => {
  const { call, writeRaw } = setup(t);
  const source = writeRaw('plain.jsonl', `${userLine(1, 'Hello.')}\n`);
  const outcome = await preview(call(), { source, fresh: true });
  assert.equal(outcome.form, 'preview', JSON.stringify(outcome.error));
  assert.equal(outcome.record.loadDisclosure, null);
});

const gitRepo = (base) => {
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.agents'), { recursive: true });
  mkdirSync(join(repo, 'tools'), { recursive: true });
  const env = { ...process.env, HOME: base, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', ...args], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  };
  git('init', '-q');
  writeFileSync(join(repo, '.agents', 'hooks.json'), '{}\n');
  writeFileSync(join(repo, '.agents', 'mcp_config.json'), '{}\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  writeFileSync(join(repo, 'tools', 'hooks.json'), '{}\n');
  return repo;
};

test('the companion preview names the repository customization counts from the git file list, tracked and untracked', (t) => {
  const base = makeTempDir(t);
  const config = fakeConfigDir(base);
  const repo = gitRepo(base);
  const transcript = writeTranscript(config.projectsDir, repo, `${SESSION}.jsonl`, [userLine(1, 'Build it.'), assistantLine(2, 'Built.'), commandLine(3, '/agy:transfer')]);
  const env = { ...process.env, HOME: base, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_RECORD: join(base, 'agy-calls'), GIT_CONFIG_NOSYSTEM: '1' };
  delete env.CLAUDE_CODE_SESSION_ID;
  const result = runNode(COMPANION, ['transfer', '--state-root', config.stateRoot, '--session', SESSION, '--args', `--source ${transcript}`], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^The seed loads every customization of this repository: 2 hooks\.json files, 1 MCP configuration files, 0 plugin manifests, 0 plugin folders and 0 agent files\. /m,
  );
  assert.doesNotMatch(result.stdout, /are unavailable/);
});
