// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the setup quota view masks the whole `agy usage --json` output before it cuts the view to 4 KiB. */

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { runSetup } from '../plugins/agy/scripts/lib/handlers/setup.mjs';
import { redact } from '../plugins/agy/scripts/lib/redact.mjs';
import { FAKE_AGY, makeTempDir } from './helpers.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const VIEW_CHARS = 4096;
// WHY: synthetic token and address forms; their letters never occur in the padding of the view.
const TOKEN = `ghp_${'Q'.repeat(36)}`;
const ADDRESS = 'quota.owner@example.com';
const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'AGYCC_DELEGATED', 'SANDBOX_RUNTIME', 'SRT_SSH_PROXY_COMMAND'];
const GOOGLE = { record: { settings: { modelProvider: null, useG1Credits: true, gcpPresent: false, trustsCwd: true }, parts: [] } };
const DEPENDENCIES = {
  inventory: () => GOOGLE,
  preflight: () => [],
  readStarts: () => [],
  prune: () => ({ removed: [], skipped: [] }),
  catalogueVersion: () => '0123456789abcdef',
  disclosureVersion: () => '0123456789abcdef',
  probeBounds: { startupMs: 10_000, helperGraceMs: 200, startupGraceMs: 200 },
};

const makeHost = (t, usageText) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const stateRoot = join(base, 'config', 'plugins', 'data', 'agy-inline', 'state');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(home);
  mkdirSync(join(stateRoot, '..'), { recursive: true });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  const env = { ...inherited, HOME: home, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_MODE: 'P-quota-text', FAKE_AGY_USAGE_TEXT: usageText, FAKE_AGY_RECORD: join(base, 'record') };
  return { repo, stateRoot, env };
};

// WHY: the test runner reports through stdout too, so the capture keeps only the setup output and passes every other chunk on.
const quotaView = async (host) => {
  const writes = [];
  const write = process.stdout.write;
  const previous = process.cwd();
  process.stdout.write = (chunk, ...rest) => {
    const text = typeof chunk === 'string' ? chunk : '';
    if (text.startsWith('{"ok"')) return writes.push(text) > 0;
    return write.call(process.stdout, chunk, ...rest);
  };
  process.chdir(host.repo);
  try {
    const code = await runSetup({ 'state-root': host.stateRoot, session: SESSION, args: '--usage', json: true }, host.env, DEPENDENCIES);
    assert.equal(code, 0);
  } finally {
    process.stdout.write = write;
    process.chdir(previous);
  }
  return JSON.parse(writes.join('')).facts.usage.text;
};

const viewWith = (secret, at) => `{"pad":"${'p'.repeat(at - 9)}","s":"${secret}","tail":"${'t'.repeat(200)}"}\n`;

test('a token across the 4 KiB cut of the quota view is masked whole before the cut', async (t) => {
  const raw = viewWith(TOKEN, VIEW_CHARS - 20);
  assert.ok(raw.indexOf(TOKEN) < VIEW_CHARS && raw.indexOf(TOKEN) + TOKEN.length > VIEW_CHARS);
  const view = await quotaView(makeHost(t, raw));
  assert.ok(!/Q{4}/.test(view), view.slice(-40));
  assert.ok(view.length <= VIEW_CHARS, `${view.length} characters`);
  assert.ok(redact(raw, null).text.startsWith(view));
});

test('an address across the 4 KiB cut of the quota view is masked whole before the cut', async (t) => {
  const raw = viewWith(ADDRESS, VIEW_CHARS - 15);
  assert.ok(raw.indexOf(ADDRESS) < VIEW_CHARS && raw.indexOf(ADDRESS) + ADDRESS.length > VIEW_CHARS);
  const view = await quotaView(makeHost(t, raw));
  assert.ok(!view.includes('quota.'), view.slice(-40));
  assert.ok(redact(raw, null).text.startsWith(view));
});
