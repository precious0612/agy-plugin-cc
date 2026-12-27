// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the test guard removes the variables of the shell and gives every test process a fresh temporary HOME, so no test sees the host or reads the agy configuration of the person who runs the suite. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT, REPO_ROOT } from './helpers.mjs';

const insideTemp = (path) => {
  const rest = relative(realpathSync(tmpdir()), realpathSync(path));
  return rest !== '' && !rest.startsWith(`..${sep}`) && rest !== '..';
};

test('Hermetic run: the guard sets HOME and USERPROFILE to one temporary folder that holds no agy configuration', () => {
  const home = process.env.HOME;
  assert.ok(home, 'HOME is set');
  assert.equal(process.env.USERPROFILE, home, 'USERPROFILE names the same folder');
  assert.ok(insideTemp(home), 'HOME lies inside the temporary folder of the test process');
  assert.ok(!readdirSync(home).includes('.gemini'), 'HOME holds no agy configuration folder');
});

test('Hermetic run: a child process that inherits the environment of a test sees the guard HOME', () => {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("node:os").homedir())'], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, process.env.HOME);
});

test('Hermetic run: a plugin host, a sandbox mark, a proxy and a credential of the shell never reach a test process', () => {
  const guard = pathToFileURL(join(REPO_ROOT, 'tests', 'agy-guard.mjs')).href;
  const shell = { SANDBOX_RUNTIME: '1', CLAUDE_PLUGIN_DATA: '/other/plugin', HTTPS_PROXY: 'http://127.0.0.1:9', GEMINI_API_KEY: 'synthetic', HOME: '/real/home', NODE_OPTIONS: '--no-warnings' };
  const look = `import { resolve } from ${JSON.stringify(pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'agy-install.mjs')).href)};\nprocess.stdout.write(JSON.stringify({ env: process.env, found: resolve(process.env).find(({ reason }) => reason === null).path }));`;
  const child = spawnSync(process.execPath, ['--import', guard, '--input-type=module', '-e', look], { env: { PATH: '/real/bin:/usr/bin', LANG: 'C', TMPDIR: tmpdir(), ...shell }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const { env, found } = JSON.parse(child.stdout);
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR', 'USERPROFILE']);
  assert.deepEqual([env.PATH, found], [`${env.HOME}/.local/bin:/real/bin:/usr/bin`, `${env.HOME}/.local/bin/agy`], 'the first agy that a search finds is the fake');
  assert.ok(relative(realpathSync(tmpdir()), env.HOME).startsWith('agy-test-home-'), env.HOME);
});
