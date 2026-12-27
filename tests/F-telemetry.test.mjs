// SPDX-License-Identifier: Apache-2.0
/** @file Checks statically that no plugin script can send telemetry: no network module, no fetch, and a loopback-only `node:net` user. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const SCRIPTS = join(PLUGIN_ROOT, 'scripts');
const NETWORK_MODULES = ['http', 'https', 'http2', 'tls', 'dgram'];
// WHY: the execution context probes a loopback listen to detect the sandbox, and the confinement check listens on loopback for a connection that must not arrive.
const NET_USERS = ['lib/confine-check.mjs', 'lib/context.mjs'];

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });

const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

const scripts = walk(SCRIPTS)
  .filter((path) => path.endsWith('.mjs'))
  .map((path) => ({ name: relative(SCRIPTS, path).replace(/\\/g, '/'), code: withoutComments(readFileSync(path, 'utf8')) }));

// WHY: only an import, a dynamic import or a require loads a module; the same word as plain text, such as an MCP transport name, loads nothing.
const loads = (code, module) => new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+|\\brequire\\s*\\(\\s*)['"](?:node:)?${module}['"]`).test(code);

test('no plugin script loads a network module of Node.js', () => {
  for (const { name, code } of scripts) {
    for (const module of NETWORK_MODULES) assert.equal(loads(code, module), false, `${name} loads ${module}`);
  }
});

test('no plugin script calls fetch or opens a WebSocket', () => {
  for (const { name, code } of scripts) assert.doesNotMatch(code, /\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b/, name);
});

test('only the two loopback listeners load node:net, and they take nothing from it that can connect', () => {
  const users = scripts.filter(({ code }) => loads(code, 'net'));
  assert.deepEqual(users.map(({ name }) => name).sort(), NET_USERS);
  for (const { name, code } of users) {
    assert.match(code, /^import \{ createServer \} from 'node:net';$/m, name);
    assert.equal(code.match(/node:net/g).length, 1, name);
    for (const [, target] of code.matchAll(/\.listen\(([^)]*)/g)) assert.match(target, /127\.0\.0\.1/, name);
  }
});
