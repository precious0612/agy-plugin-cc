// SPDX-License-Identifier: Apache-2.0
/** @file Checks what holds for every plugin script: its header, that each import and type reference names something that exists, and that only named modules start programs. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const SCRIPTS = join(PLUGIN_ROOT, 'scripts');
const modules = new Map(readdirSync(SCRIPTS, { recursive: true }).map(String).filter((name) => name.endsWith('.mjs')).map((name) => [join(SCRIPTS, name), readFileSync(join(SCRIPTS, name), 'utf8')]));
const nameOf = (path) => relative(SCRIPTS, path).split(sep).join('/');
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

const declaredIn = (text) =>
  new Set([
    ...[...text.matchAll(/@typedef\s+(?:\{[\s\S]*?\}\s+)?([A-Za-z_]\w*)/g)].map((match) => match[1]),
    ...[...text.matchAll(/export\s+(?:const|class|function|async function)\s+([A-Za-z_]\w*)/g)].map((match) => match[1]),
    ...[...text.matchAll(/^export\s+\{([^}]*)\}/gm)].flatMap((match) => match[1].split(',').map((name) => name.trim())),
  ]);

test('every plugin script starts with the SPDX line and a file responsibility', () => {
  for (const [path, text] of modules) {
    const lines = text.split('\n');
    assert.equal(lines[0] === '#!/usr/bin/env node' ? lines[1] : lines[0], '// SPDX-License-Identifier: Apache-2.0', nameOf(path));
    assert.ok(lines.slice(0, 4).some((line) => line.startsWith('/** @file ')), nameOf(path));
  }
});

test('every import and every type reference names something that its module has', () => {
  for (const [path, text] of modules) {
    const imports = [...text.matchAll(/^import\s+(?:\{([^}]*)\}|\* as \w+)\s+from\s+'(\.[^']+)';/gm)].map(([, names, from]) => [from, (names ?? '').split(',').map((name) => name.trim().split(/\s+as\s+/)[0]).filter(Boolean)]);
    const types = [...text.matchAll(/import\('(\.[^']+)'\)\.([A-Za-z_]\w*)/g)].map(([, from, name]) => [from, [name]]);
    for (const [from, names] of [...imports, ...types]) {
      const target = modules.get(join(dirname(path), from));
      assert.ok(target !== undefined, `${nameOf(path)} names the missing module ${from}`);
      for (const name of names) assert.ok(declaredIn(target).has(name), `${nameOf(path)} names ${from}#${name}`);
    }
  }
});

const importing = (what) => [...modules].filter(([, text]) => new RegExp(`^import .*${what}`, 'm').test(withoutComments(text))).map(([path]) => nameOf(path)).sort();

test('only named modules can start a program, and only one of them starts agy', () => {
  assert.deepEqual(importing("'node:child_process'"), ['lib/confine-check.mjs', 'lib/git-call.mjs', 'lib/process.mjs']);
  assert.deepEqual(importing('\\bspawnDetached\\b'), ['lib/confine-start.mjs', 'lib/job-start.mjs'], 'the confinement and the supervisor');
  assert.deepEqual([importing('\\baskAgent\\b'), importing('backend-print\\.mjs'), importing('\\brunAgent\\b')], [['lib/agent-run.mjs'], ['lib/agent-run.mjs'], ['lib/job-supervisor.mjs']]);
  // The product has one isolation, and the supervisor program alone brings it in.
  assert.deepEqual([importing('\\bstartConfined\\b'), importing('agent-isolation\\.mjs')], [['lib/agent-isolation.mjs', 'lib/confine-check.mjs', 'lib/executor.mjs'], ['agy-supervisor.mjs']]);
});
