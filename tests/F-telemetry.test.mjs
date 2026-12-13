// SPDX-License-Identifier: Apache-2.0
/** @file Checks statically that no plugin script can send telemetry: no network module, no fetch, and a loopback-only `node:net` user. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const SCRIPTS = join(PLUGIN_ROOT, 'scripts');
const NETWORK_MODULES = ['http', 'https', 'http2', 'tls', 'dgram'];
// WHY: the execution context probes a loopback listen to detect the sandbox, and it is the only module that may load node:net.
const NET_USERS = new Set(['lib/context.mjs']);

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

test('only the execution context loads node:net', () => {
  for (const { name, code } of scripts.filter((script) => !NET_USERS.has(script.name))) assert.equal(loads(code, 'net'), false, name);
});
