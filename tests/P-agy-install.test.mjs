// SPDX-License-Identifier: Apache-2.0
/** @file Checks agy resolution, the version-form rule and the environment policy of agy processes. */

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyEnv, agyProbeEnv } from '../plugins/agy/scripts/lib/agy-env.mjs';
import { cleanupAfterRun } from '../plugins/agy/scripts/lib/agy-conversations.mjs';
import { candidates, probeVersion, resolve, signIn } from '../plugins/agy/scripts/lib/agy-install.mjs';
import { pickInstallation } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { forAll } from './generators.mjs';
import { FAKE_AGY, installFakeAgyOnPath, makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';

test('an override that names a .mjs script starts with the running Node.js binary', () => {
  assert.deepEqual(candidates({ AGYCC_AGY_PATH: FAKE_AGY, PATH: '' }), [
    { path: FAKE_AGY, command: process.execPath, prefix: [FAKE_AGY], source: 'override' },
  ]);
});

test('PATH resolution takes absolute entries with the exact name and skips relative entries and IDE bundles', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const bin = join(base, 'bin');
  const bundle = join(base, 'Antigravity.app', 'bin');
  mkdirSync(bin);
  mkdirSync(bundle, { recursive: true });
  const onPath = installFakeAgyOnPath(bin);
  installFakeAgyOnPath(bundle);
  const found = candidates({ PATH: ['relative/bin', bundle, bin].join(':'), HOME: base });
  assert.deepEqual(found.map((candidate) => candidate.path), [onPath]);
  assert.equal(probeVersion(found[0], { ...process.env, FAKE_AGY_VERSION: '1.5.20' }).version, '1.5.20');
});

test('one resolver: with ~/.gemini/bin first on PATH, the probe, the run and the cleanup use the agy that setup selects', { skip: !POSIX }, async (t) => {
  const home = makeTempDir(t);
  const gemini = join(home, '.gemini', 'bin');
  const local = join(home, '.local', 'bin');
  mkdirSync(gemini, { recursive: true });
  mkdirSync(local, { recursive: true });
  installFakeAgyOnPath(gemini);
  const selected = installFakeAgyOnPath(local);
  const env = { HOME: home, PATH: [gemini, local].join(':') };
  assert.deepEqual(resolve(env, process.platform).map((verdict) => [verdict.path, verdict.verdict]), [[selected, 'selected']], 'setup and the launch gate');
  assert.deepEqual(candidates(env).map((candidate) => candidate.path), [selected]);
  assert.equal(pickInstallation(env).candidate.path, selected, 'the permissions probe and the run');
  const used = [];
  const clean = async (installation, cwd, conversationId) => (used.push(installation.path), { conversationId, result: 'cleaned' });
  await cleanupAfterRun({ request: { kind: 'review', workspaceRoot: home }, cleanup: true }, { conversationId: 'conversation-1' }, env, { clean });
  assert.deepEqual(used, [selected], 'the conversation cleanup');
});

test('one resolver: generative; candidates are the passing candidates of resolve, in order', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const home = join(base, 'home');
  const folders = ['home/.gemini/bin', 'home/.local/bin', 'home/.antigravity/bin', 'ide/Antigravity.app/bin', 'one', 'two', 'empty'].map((name) => join(base, name));
  for (const folder of folders) mkdirSync(folder, { recursive: true });
  for (const folder of folders.filter((folder) => !folder.endsWith('empty'))) installFakeAgyOnPath(folder);
  forAll(100, 3131, (random) => {
    const entries = folders.filter(() => random() < 0.6).sort(() => random() - 0.5);
    const env = { HOME: home, PATH: [...entries, ...(random() < 0.3 ? ['relative/bin'] : [])].join(':') };
    const passing = resolve(env, process.platform).filter((verdict) => verdict.verdict !== 'skipped').map((verdict) => verdict.candidate);
    assert.deepEqual(candidates(env), passing, env.PATH);
  });
});

test('a version probe that prints no bare version fails the version-form rule', () => {
  const [candidate] = candidates({ AGYCC_AGY_PATH: FAKE_AGY });
  assert.deepEqual(probeVersion(candidate, { ...process.env, FAKE_AGY_VERSION: '1.5.20 (beta)' }), {
    ok: false,
    reason: 'agy --version printed no bare version',
  });
});

test('the sign-in probe reports unknown, not signed out, when a proxy refuses agy', async (t) => {
  const base = makeTempDir(t);
  const standIn = (name, stderr) => {
    const path = join(base, `${name}.mjs`);
    writeFileSync(path, `process.stderr.write(${JSON.stringify(`${stderr}\n`)});\nprocess.exitCode = 1;\n`);
    return { version: '1.5.25', candidate: { path, command: process.execPath, prefix: [path], source: 'override' } };
  };
  const options = { env: { ...process.env }, cwd: base, bounds: { startupMs: 10_000, helperGraceMs: 200, startupGraceMs: 200 } };
  for (const text of ['HTTP 407 Proxy Authentication Required', 'captive portal detected; please sign in to the network']) {
    assert.equal((await signIn(standIn('proxy', text), options)).state, 'unknown', text);
  }
  assert.equal((await signIn(standIn('signed-out', 'authentication required'), options)).state, 'signed_out', 'a sign-in text alone still reads as signed out');
});

test('every agy process carries the delegation marker, and probes also hold self-updates', () => {
  const parent = { PATH: '/bin', KEEP: 'yes' };
  assert.deepEqual(agyEnv(parent), { PATH: '/bin', KEEP: 'yes', AGYCC_DELEGATED: '1' });
  assert.deepEqual(agyProbeEnv(parent), { PATH: '/bin', KEEP: 'yes', AGYCC_DELEGATED: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  assert.deepEqual(parent, { PATH: '/bin', KEEP: 'yes' }, 'the parent environment stays unchanged');
});
