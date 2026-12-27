// SPDX-License-Identifier: Apache-2.0
/** @file Checks which installed agy is found, and the environment that every agy process gets. */

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { agyEnv, proxiesOutOfReach, proxiesWithPassword } from '../plugins/agy/scripts/lib/agy-env.mjs';
import { resolve } from '../plugins/agy/scripts/lib/agy-install.mjs';
import { installFakeAgy, makeTempDir } from './helpers.mjs';

test('PATH gives the programs with the exact name in absolute folders, then the default folder; the others are skipped with a reason', (t) => {
  const base = makeTempDir(t);
  const [bin, bundle, app, gemini, local, folders] = ['bin', 'Antigravity.app/bin', '.antigravity/bin', '.gemini/bin', '.local/bin', 'folders'].map((name) => join(base, name));
  for (const folder of [bin, bundle, app, gemini, local, join(folders, 'agy')]) mkdirSync(folder, { recursive: true });
  const [onPath, inBundle, inApp, , byDefault] = [bin, bundle, app, gemini, local].map((folder) => installFakeAgy(folder));
  // The program lies there too, but such an entry means another place in each folder.
  const relativeEntry = relative(process.cwd(), bin);
  const env = { PATH: [relativeEntry, '', bundle, app, gemini, folders, bin, bin, join(base, 'missing')].join(':'), HOME: base };
  assert.deepEqual(resolve(env).map(({ path, reason, source }) => [path, reason, source]), [[inBundle, 'ide_folder', 'path'], [inApp, 'ide_folder', 'path'], [join(folders, 'agy'), 'not_executable', 'path'], [onPath, null, 'path'], [byDefault, null, 'default']]);
  assert.deepEqual(resolve({}), []);
});

test('the path that an installation names is the only one that counts, and its links are followed', (t) => {
  const base = makeTempDir(t);
  const [bin, other] = ['bin', 'other'].map((name) => join(base, name));
  for (const folder of [bin, other]) mkdirSync(folder);
  const [onPath, elsewhere] = [bin, other].map((folder) => installFakeAgy(folder));
  const env = { PATH: bin, HOME: base };
  const verdictOn = (configured) => resolve(env, { configured }).map(({ realPath, reason, source }) => [realPath, reason, source]);
  assert.deepEqual(verdictOn(elsewhere), [[elsewhere, null, 'configured']]);
  const link = join(base, 'agy');
  symlinkSync(onPath, link);
  assert.deepEqual(verdictOn(link), [[onPath, null, 'configured']]);
  chmodSync(elsewhere, 0o600);
  assert.deepEqual(verdictOn(elsewhere), [[elsewhere, 'not_executable', 'configured']]);
  for (const [path, reason] of [[join(base, 'missing', 'agy'), 'broken_link'], [join(base, 'program'), 'wrong_name']]) assert.deepEqual(verdictOn(path), [[null, reason, 'configured']]);
});

test('agy gets a few named values, fixed ones of the plugin, and nothing else of the shell', () => {
  const taken = { HOME: '/home/u', USER: 'u', LOGNAME: 'u', https_proxy: 'http://127.0.0.1:6152', NO_PROXY: 'localhost,127.0.0.1' };
  const fixed = { LANG: 'en_US.UTF-8', TERM: 'dumb', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', AGYCC_DELEGATED: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', TMPDIR: '/run/tmp' };
  const shell = { ...taken, PATH: '/tools/bin', LANG: 'de_DE', TMPDIR: '/tmp', AGYCC_DELEGATED: '0', AGY_CLI_DISABLE_AUTO_UPDATE: 'false', KEEP: 'no', NODE_OPTIONS: '--inspect', USERNAME: undefined };
  assert.deepEqual(agyEnv(shell, '/run/tmp'), { ...taken, ...fixed });
  assert.deepEqual(agyEnv({}, '/run/tmp'), fixed);
});

test('a proxy that the confinement of macOS does not open is named: another host on another port than 443', () => {
  const near = ['http://localhost:6152', 'socks5h://127.0.0.1:1080', 'http://[::1]:3128', '127.0.0.1:8080', 'http://proxy.example:443', 'https://proxy.example', ''];
  const far = ['http://proxy.example:8080', 'proxy.example:3128', 'http://proxy.example', 'https://proxy.example:8443', 'http://127.0.0.2:1', 'http://localhost.example:1', '://'];
  for (const value of near) assert.deepEqual(proxiesOutOfReach({ HTTPS_PROXY: value }), [], value);
  for (const value of far) assert.deepEqual(proxiesOutOfReach({ all_proxy: value, NO_PROXY: value, no_proxy: value }), ['all_proxy'], value);
});

test('a proxy whose address holds a name or a password never reaches agy, and it is named', () => {
  const secret = { HTTPS_PROXY: 'http://user:synthetic@proxy.example:8080', http_proxy: 'http://user@proxy.example', ALL_PROXY: 'user:synthetic@proxy.example:1080', all_proxy: 'socks5h://:synthetic@127.0.0.1:1' };
  assert.deepEqual(proxiesWithPassword({ ...secret, HTTP_PROXY: 'http://proxy.example:8080', NO_PROXY: '*', https_proxy: 'proxy.example:8080' }).sort(), Object.keys(secret).sort());
  assert.ok(!JSON.stringify(agyEnv(secret, '/t')).includes('synthetic'));
});
