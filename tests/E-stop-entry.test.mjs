// SPDX-License-Identifier: Apache-2.0
/** @file Checks the real Stop entry: the imports, the input bound, the host guard, the output shape and the workspace key. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inputWorkspace } from '../plugins/agy/scripts/lib/stop-hook.mjs';
import { keyOf } from '../plugins/agy/scripts/lib/workspace.mjs';
import { STOP_HOOK, enableGate, hookEnv, runWithOpenStdin } from './fixtures/state/E-stop-entry-runs.mjs';
import { PLUGIN_ROOT, runNode } from './helpers.mjs';
import { jobDirs, makeRuntime } from './runtime-fixture.mjs';

const STOP_MODULE = join(PLUGIN_ROOT, 'scripts', 'lib', 'stop-hook.mjs');
const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';

test('IT6 Entry imports: only fs, path and process before check 3; no gate module before check 5', () => {
  const entry = readFileSync(STOP_HOOK, 'utf8');
  assert.deepEqual([...entry.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1]), []);
  assert.deepEqual([...entry.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]), ['./lib/stop-hook.mjs']);
  const versionGuard = entry.indexOf('>= NODE_FLOOR');
  const hostGuard = entry.indexOf('AGYCC_DELEGATED');
  assert.ok(versionGuard > 0 && versionGuard < hostGuard && hostGuard < entry.indexOf("import('./lib/stop-hook.mjs')"));
  const source = readFileSync(STOP_MODULE, 'utf8');
  assert.deepEqual([...source.matchAll(/^\s*import\s[^'"(]*['"]([^'"]+)['"]/gm)].map((match) => match[1]).sort(), ['fs', 'path', 'process']);
  const dynamic = [...source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => ({ name: match[1], at: match.index }));
  assert.deepEqual([...new Set(dynamic.map((entry) => entry.name))].sort(), ['./gate-hook.mjs', './gate-policy.mjs', './workspace.mjs']);
  const runStart = source.indexOf('export const runStopHook');
  const fastPath = source.indexOf('gateEnabledAnywhere(dataDir)', runStart);
  const stdinRead = source.indexOf('readStopInput(', runStart);
  const workspaceCheck = source.indexOf('gateEnabledIn(dataDir, workspace.key)', runStart);
  const gateLoad = source.indexOf("import('./gate-hook.mjs')", runStart);
  assert.ok(fastPath < stdinRead && stdinRead < workspaceCheck && workspaceCheck < gateLoad);
  const workspaceModule = readFileSync(join(PLUGIN_ROOT, 'scripts', 'lib', 'workspace.mjs'), 'utf8');
  assert.deepEqual([...workspaceModule.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1]).sort(), ['node:crypto', 'node:fs', 'node:path']);
});

test('IT6 Input bound: an open stdin ends the read at 2 s; notice only where gate.json exists', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t);
  const options = { env: hookEnv(runtime), cwd: runtime.repo };
  enableGate(runtime, 'other-0000000000000000');
  const elsewhere = await runWithOpenStdin(options, 10_000);
  assert.equal(elsewhere.code, 0);
  assert.equal(elsewhere.stdout, '');
  assert.ok(elsewhere.ms >= 1900, `${elsewhere.ms} ms`);
  enableGate(runtime, keyOf(realpathSync(runtime.repo)));
  const here = await runWithOpenStdin(options, 10_000);
  assert.equal(here.code, 0);
  assert.deepEqual(JSON.parse(here.stdout), { systemMessage: 'agy review gate: the hook input did not end within 2 s. Claude stops without a review.' });
  assert.ok(here.ms >= 1900 && here.ms < 6000, `${here.ms} ms`);
  const invalid = runNode(STOP_HOOK, ['Stop'], { ...options, input: 'not json' });
  assert.match(JSON.parse(invalid.stdout).systemMessage, /did not end within 2 s/);
  assert.deepEqual(jobDirs(runtime.stateRoot), []);
});

test('IT6 Host guard: empty plugin variables or AGYCC_DELEGATED print {} and create no gate job', (t) => {
  const runtime = makeRuntime(t);
  enableGate(runtime, keyOf(realpathSync(runtime.repo)));
  const input = JSON.stringify({ session_id: SESSION, cwd: runtime.repo, stop_hook_active: false });
  for (const extra of [{ CLAUDE_PLUGIN_ROOT: '' }, { CLAUDE_PLUGIN_DATA: '' }, { AGYCC_DELEGATED: '1' }]) {
    const run = runNode(STOP_HOOK, ['Stop'], { env: hookEnv(runtime, extra), cwd: runtime.repo, input });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, '{}\n');
  }
  assert.deepEqual(jobDirs(runtime.stateRoot), []);
});

test('IT6 Output shape: the real entry prints no text or one JSON object and exits 0 on every gated path', (t) => {
  const runtime = makeRuntime(t);
  enableGate(runtime, keyOf(realpathSync(runtime.repo)));
  const options = { env: hookEnv(runtime), cwd: runtime.repo };
  const inputs = [
    { session_id: SESSION, cwd: runtime.repo, stop_hook_active: true },
    { session_id: '../escape', cwd: runtime.repo, stop_hook_active: false },
    { session_id: SESSION, cwd: runtime.repo, stop_hook_active: false, last_assistant_message: 'done' },
    { session_id: SESSION, cwd: join(runtime.repo, 'missing-folder'), stop_hook_active: false },
  ];
  const outputs = inputs.map((input) => runNode(STOP_HOOK, ['Stop'], { ...options, input: JSON.stringify(input) }));
  for (const run of outputs) {
    assert.equal(run.status, 0);
    if (run.stdout === '') continue;
    assert.equal(run.stdout.trimEnd().includes('\n'), false);
    assert.ok(Object.keys(JSON.parse(run.stdout)).every((key) => ['decision', 'reason', 'systemMessage'].includes(key)));
  }
  assert.equal(outputs[0].stdout, '');
  assert.deepEqual(JSON.parse(outputs[1].stdout), { systemMessage: 'agy review gate: internal error (session_id). Claude stops without a review.' });
  assert.equal(outputs[3].stdout, '');
});

test('IT6 Permutations: the Stop entry and setup resolve one workspace key from a subfolder and from CLAUDE_PROJECT_DIR', async (t) => {
  const runtime = makeRuntime(t);
  const root = realpathSync(runtime.repo);
  mkdirSync(join(runtime.repo, 'src', 'deep'), { recursive: true });
  const expected = { root, key: keyOf(root) };
  assert.deepEqual(await inputWorkspace({ cwd: join(runtime.repo, 'src', 'deep') }, {}, '/'), expected);
  assert.deepEqual(await inputWorkspace({}, { CLAUDE_PROJECT_DIR: runtime.repo }, '/'), expected);
  assert.deepEqual(await inputWorkspace(null, {}, join(runtime.repo, 'src')), expected);
  assert.equal(await inputWorkspace({ cwd: join(runtime.repo, 'gone') }, { CLAUDE_PROJECT_DIR: runtime.repo }, '/'), null);
});
