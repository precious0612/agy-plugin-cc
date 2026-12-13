// SPDX-License-Identifier: Apache-2.0
/** @file Checks the facts that the first stage of the launch gate collects in temporary folders before it writes anything. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { launcherKey } from '../plugins/agy/scripts/lib/launcher-registry.mjs';
import { FAKE_AGY, PLUGIN_ROOT, makeTempDir, runNode } from './helpers.mjs';

const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
const SESSION = '11111111-1111-4111-8111-111111111111';
const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONFIG_DIR', 'AGYCC_DELEGATED', 'SANDBOX_RUNTIME', 'SRT_SSH_PROXY_COMMAND'];

/**
 * Writes the registry entry of a plugin root, as the SessionStart hook writes it, and returns the real root path.
 *
 * @param {string} dataFolder - The plugin data folder.
 * @param {string} root - The plugin root, which the function creates.
 * @returns {string} The real path of the root.
 */
const register = (dataFolder, root) => {
  mkdirSync(root, { recursive: true });
  const real = realpathSync(root);
  mkdirSync(join(dataFolder, 'launcher', 'roots'), { recursive: true });
  writeFileSync(join(dataFolder, 'launcher', 'roots', `${launcherKey(real)}.json`), JSON.stringify({ root: real }));
  return real;
};

test('M5-transfer-setup-env#4: a sandboxed setup or review reads the launcher registry, so its sandbox_retry withholds the entry while a registered root lies in the working folder', (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const dataFolder = join(base, 'config', 'plugins', 'data', 'agy-inline');
  const stateRoot = join(dataFolder, 'state');
  mkdirSync(join(base, 'home'));
  mkdirSync(join(base, 'tmp'));
  spawnSync('git', ['init', '-q', repo], { env: { ...process.env, HOME: join(base, 'home') } });
  // WHY: a review resolves its target before the gate, and an untracked file gives it a working-tree target.
  writeFileSync(join(repo, 'notes.txt'), 'one change\n');
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  // WHY: TMPDIR names a folder of its own, so only the working folder makes the first root sandbox-writable.
  const env = { ...inherited, HOME: join(base, 'home'), TMPDIR: join(base, 'tmp'), AGYCC_AGY_PATH: FAKE_AGY, SANDBOX_RUNTIME: '1' };
  const call = (subcommand) => runNode(COMPANION, [subcommand, '--state-root', stateRoot, '--session', SESSION, '--args', ''], { cwd: repo, env });
  const risky = register(dataFolder, join(repo, 'plugins', 'agy'));
  for (const subcommand of ['setup', 'review']) {
    const run = call(subcommand);
    assert.match(run.stdout, /^sandbox_retry: this call ran inside the Claude Code sandbox/, `${subcommand}: ${run.stdout}${run.stderr}`);
    assert.ok(run.stdout.includes(`No exclusion entry is shown: a registered plugin root lies in a folder that sandboxed commands can write (${risky}).`), `${subcommand}: ${run.stdout}`);
    assert.ok(!run.stdout.includes('excludedCommands'), `${subcommand} prints no exclusion entry`);
  }
  assert.deepEqual(readdirSync(dataFolder), ['launcher'], 'the first stage writes no state root');
  rmSync(join(dataFolder, 'launcher'), { recursive: true });
  register(dataFolder, join(base, 'elsewhere', 'agy'));
  const safe = call('review');
  assert.match(safe.stdout, /^sandbox_retry: /);
  assert.ok(safe.stdout.includes('excludedCommands'), `a root outside every sandbox-writable folder keeps the entry: ${safe.stdout}`);
});
