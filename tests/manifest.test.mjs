// SPDX-License-Identifier: Apache-2.0
/** @file Checks the plugin and marketplace manifests, the licence files and the brand rule of shipped text. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = new URL('..', import.meta.url).pathname;
const PLUGIN = join(ROOT, 'plugins', 'agy');
const DESCRIPTION =
  'Get code reviews and hand off coding tasks to a second agent from your session; works with the Google Antigravity CLI.';
const NON_AFFILIATION =
  'Google is a trademark of Google LLC, and Google Antigravity is a Google product. This plugin is an independent project and is not endorsed by, sponsored by, or affiliated with Google.';
// WHY: only LICENSE and NOTICE may name the reference plugin or its vendor in shipped text.
const BRAND = /\bcodex\b|openai|\bgpt\b/i;
const LICENCE_FILES = new Set(['LICENSE', 'NOTICE']);

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const shippedFiles = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? shippedFiles(path) : [path];
  });

test('plugin.json declares the name, description, licence and host window of the design', () => {
  const manifest = readJson(join(PLUGIN, '.claude-plugin', 'plugin.json'));
  assert.equal(manifest.name, 'agy');
  assert.equal(manifest.displayName, 'Agy');
  assert.equal(manifest.description, DESCRIPTION);
  assert.equal(manifest.license, 'Apache-2.0');
  assert.deepEqual(manifest.engines, { 'claude-code': '>=2.1.323' });
  const { review_before_stop: review, ...others } = manifest.userConfig;
  assert.deepEqual([review.type, review.default, others], ['boolean', false, {}], 'the one switch of the plugin, and it is off');
  assert.equal(manifest.network, undefined);
});

test('the marketplace entry matches plugin.json', () => {
  const manifest = readJson(join(PLUGIN, '.claude-plugin', 'plugin.json'));
  const market = readJson(join(ROOT, '.claude-plugin', 'marketplace.json'));
  const entry = market.plugins.find((p) => p.name === 'agy');
  assert.ok(entry);
  assert.equal(entry.source, './plugins/agy');
  assert.equal(entry.description, manifest.description);
  assert.equal(entry.version, manifest.version);
  assert.equal(market.metadata.version, manifest.version);
  assert.doesNotMatch(market.name, /google|antigravity|anthropic|claude|openai|codex/i);
});

test('the plugin folder ships LICENSE and a NOTICE with the reference attribution', () => {
  assert.match(readFileSync(join(PLUGIN, 'LICENSE'), 'utf8'), /Apache License\s+Version 2\.0/);
  assert.match(readFileSync(join(PLUGIN, 'NOTICE'), 'utf8'), /Copyright 2026 OpenAI/);
});

test('no shipped file except LICENSE and NOTICE names the reference plugin or its vendor', () => {
  const offenders = shippedFiles(PLUGIN)
    .filter((path) => !LICENCE_FILES.has(path.split('/').pop()))
    .filter((path) => BRAND.test(readFileSync(path, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the README carries the non-affiliation line that names Google only', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes(NON_AFFILIATION));
  assert.doesNotMatch(readme, /Anthropic/);
});
