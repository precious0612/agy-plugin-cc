// SPDX-License-Identifier: Apache-2.0
/** @file Checks the frozen extension points: dispatch tables, rule slots, module headers, stub names and cross-module type references. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { PROFILES } from '../plugins/agy/scripts/lib/agy-profiles.mjs';
import { SUBCOMMANDS } from '../plugins/agy/scripts/lib/companion.mjs';
import { KIND_HANDLERS } from '../plugins/agy/scripts/lib/kinds.mjs';
import { KIND_MODULES, RULE_TABLES } from '../plugins/agy/scripts/lib/outcome.mjs';
import { VIEWS } from '../plugins/agy/scripts/lib/render.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';

const SCRIPTS = join(PLUGIN_ROOT, 'scripts');
const LIB = join(SCRIPTS, 'lib');
const OPTIONAL_KIND_HOOKS = ['onEvent', 'verify', 'beforeResult', 'afterTerminal'];

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });

const modules = walk(SCRIPTS).filter((path) => path.endsWith('.mjs'));
const sourceOf = (path) => readFileSync(path, 'utf8');
const moduleName = (path) => relative(LIB, path).replace(/\\/g, '/').replace(/\.mjs$/, '');

const declaredNames = (source) =>
  new Set([
    ...[...source.matchAll(/@typedef\s+(?:\{[\s\S]*?\}\s+)?([A-Za-z_]\w*)/g)].map((match) => match[1]),
    ...[...source.matchAll(/export\s+(?:const|class|function|async function)\s+([A-Za-z_]\w*)/g)].map((match) => match[1]),
  ]);

test('every plugin script starts with the SPDX line and a file responsibility', () => {
  for (const path of modules) {
    const lines = sourceOf(path).split('\n');
    assert.equal(lines[0], '// SPDX-License-Identifier: Apache-2.0', relative(PLUGIN_ROOT, path));
    assert.ok(lines.slice(0, 4).some((line) => line.startsWith('/** @file ')), relative(PLUGIN_ROOT, path));
  }
});

test('every stub names the module that holds it', () => {
  for (const path of modules.filter((candidate) => candidate.startsWith(LIB))) {
    for (const match of sourceOf(path).matchAll(/not implemented: ([\w/-]+)\./g)) assert.equal(match[1], moduleName(path));
  }
});

test('every cross-module type reference names a type or export of its module', () => {
  const names = new Map(modules.map((path) => [path, declaredNames(sourceOf(path))]));
  for (const path of modules) {
    for (const match of sourceOf(path).matchAll(/import\('(\.\.?\/[\w/-]+\.mjs)'\)\.([A-Za-z_]\w*)/g)) {
      const target = join(dirname(path), match[1]);
      assert.ok(names.has(target), `${relative(PLUGIN_ROOT, path)} references the missing module ${match[1]}`);
      assert.ok(names.get(target).has(match[2]), `${relative(PLUGIN_ROOT, path)} references ${match[1]}#${match[2]}`);
    }
  }
});

test('every subcommand handler exports its grammar and its entry', () => {
  for (const [name, handler] of Object.entries(SUBCOMMANDS)) {
    assert.equal(typeof handler.grammar, 'object', name);
    assert.equal(typeof handler.run, 'function', name);
  }
});

test('every job kind implements the kind interface', () => {
  for (const [kind, handler] of Object.entries(KIND_HANDLERS)) {
    for (const member of ['prepare', 'buildPrompt', 'buildResult']) assert.equal(typeof handler[member], 'function', `${kind}.${member}`);
    for (const member of OPTIONAL_KIND_HOOKS.filter((hook) => hook in handler)) assert.equal(typeof handler[member], 'function', `${kind}.${member}`);
  }
});

test('every permission profile part carries its name and its four operations', () => {
  for (const [name, part] of Object.entries(PROFILES)) {
    assert.equal(part.name, name);
    for (const member of ['overlay', 'expectations', 'requestTable', 'argv']) assert.equal(typeof part[member], 'function', `${name}.${member}`);
  }
});

test('every rule slot belongs to a rule module that lists it, and every listed slot sits in a table', () => {
  const owners = new Set(Object.values(RULE_TABLES).flatMap((table) => table.map(([, owner]) => owner)));
  for (const [kind, table] of Object.entries(RULE_TABLES)) {
    for (const [slot, owner] of table) assert.ok(owner.SLOTS.includes(slot), `${kind} slot ${slot}`);
    assert.equal(new Set(table.map(([slot]) => slot)).size, table.length, `${kind} lists a slot twice`);
  }
  for (const owner of owners) {
    assert.equal(typeof owner.ACTIVE, 'boolean');
    assert.equal(typeof owner.matchSlot, 'function');
    assert.equal(typeof owner.notices, 'function');
    for (const slot of owner.SLOTS) assert.ok(Object.values(RULE_TABLES).some((table) => table.some(([entry, holder]) => entry === slot && holder === owner)), slot);
  }
  for (const [kind, kindModule] of Object.entries(KIND_MODULES)) assert.equal(typeof kindModule.stateFor, 'function', kind);
});

test('every view name maps to a renderer', () => {
  for (const [name, renderer] of Object.entries(VIEWS)) assert.equal(typeof renderer, 'function', name);
});
