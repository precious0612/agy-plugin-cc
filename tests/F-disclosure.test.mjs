// SPDX-License-Identifier: Apache-2.0
/** @file Checks the disclosure catalogue: stored versions, rendering, egress consent points, the brand and legal rules, and the README section. */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { catalogueVersion, entries, readmeSection, text, version } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { PLUGIN_ROOT, REPO_ROOT, makeTempDir } from './helpers.mjs';

const hash16 = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const EGRESS_CLASSES = ['review', 'rescue', 'gate', 'seed', 'probe', 'setup-probes', 'cleanup'];

const nonAffiliationLine = () => {
  const source = readFileSync(join(REPO_ROOT, 'tests', 'manifest.test.mjs'), 'utf8');
  return source.match(/const NON_AFFILIATION =\s*'([^']+)'/)[1];
};

test('every stored text version equals the version recomputed from its template', () => {
  for (const entry of entries()) assert.equal(entry.version, hash16(entry.template), entry.id);
});

test('the catalogue version equals the hash over every text version in catalogue order', () => {
  assert.equal(catalogueVersion(), hash16(entries().map((entry) => entry.version).join('\n')));
});

test('ids are unique and of the documented forms', () => {
  const ids = entries().map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^(?:first-run|gate|transfer|egress\.[a-z-]+|readme\.[a-z-]+)$/);
  assert.deepEqual(
    entries()
      .filter((entry) => entry.kind === 'egress')
      .map((entry) => entry.id),
    EGRESS_CLASSES.map((jobClass) => `egress.${jobClass}`),
  );
});

test('every egress row names its consent point inside its row text', () => {
  for (const entry of entries().filter((candidate) => candidate.kind === 'egress')) {
    assert.ok(entry.consentPoint && entry.consentPoint.length > 0, entry.id);
    assert.ok(entry.template.includes(`| ${entry.consentPoint} |`), entry.id);
  }
  for (const entry of entries().filter((candidate) => candidate.kind !== 'egress')) assert.equal(entry.consentPoint, null, entry.id);
});

test('text fills the parameters, ends with a line break and refuses a missing value', () => {
  const gate = text('gate', { WORKSPACE_ROOT: '/repo', POLICY: 'block' });
  assert.ok(gate.startsWith('Review gate on for /repo. Failure policy: block.\n'));
  assert.ok(gate.endsWith('\n'));
  assert.deepEqual(entries().find((entry) => entry.id === 'gate').params, ['WORKSPACE_ROOT', 'POLICY']);
  assert.throws(() => text('gate', { POLICY: 'block' }), /WORKSPACE_ROOT/);
  assert.throws(() => text('no-such-text'), /no text/);
  assert.equal(version('transfer'), hash16(entries().find((entry) => entry.id === 'transfer').template));
});

test('the transfer disclosure names the hook risk, the unmapped-tool residual and the policy-gate residual', () => {
  const transfer = text('transfer');
  assert.match(transfer, /Repository hooks and MCP server commands run with your rights/);
  assert.match(transfer, /unmapped tool fails the seed only after it ran/);
  assert.match(transfer, /policy gate, not a security boundary/);
  assert.equal(transfer.trimEnd().split('\n').length, 7);
});

test('the first-run notice has the eight lines of the design', () => {
  assert.equal(text('first-run').trimEnd().split('\n').length, 8);
});

test('the README items name the accepted residuals that the architect decided', () => {
  const ids = new Set(entries().map((entry) => entry.id));
  for (const id of ['readme.seed-profile', 'readme.import', 'readme.transfer-consent', 'readme.transcript-read', 'readme.repository-customizations', 'readme.cleanup-scope', 'readme.telemetry']) {
    assert.ok(ids.has(id), id);
  }
  assert.match(text('readme.repository-customizations'), /transfer seeds/);
});

test('no catalogue text names the reference vendor or Anthropic, and the legal line names Google only', () => {
  for (const entry of entries()) assert.doesNotMatch(entry.template, /\bcodex\b|openai|\bgpt\b|anthropic/i, entry.id);
  const section = readmeSection();
  assert.ok(section.includes(`\n${nonAffiliationLine()}\n`));
  assert.doesNotMatch(section, /anthropic/i);
});

test('the README section renders the egress table, every item and the catalogue version', () => {
  const section = readmeSection();
  assert.ok(section.startsWith('## What leaves your machine\n'));
  assert.ok(section.endsWith('\n'));
  for (const entry of entries().filter((candidate) => candidate.kind === 'egress')) assert.ok(section.includes(`\n${entry.template}\n`), entry.id);
  for (const entry of entries().filter((candidate) => candidate.kind === 'readme' && !['readme.intro', 'readme.legal'].includes(candidate.id))) {
    assert.ok(section.includes(`\n- ${entry.template}\n`), entry.id);
  }
  assert.ok(section.includes(catalogueVersion()));
});

test('the README holds the section exactly as the catalogue renders it', (t) => {
  const readmePath = join(REPO_ROOT, 'README.md');
  const readme = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : '';
  if (!readme.includes('## What leaves your machine')) {
    t.todo('the README owner pastes readmeSection() into README.md [blocked: the README section lands in S6]');
    return;
  }
  assert.ok(readme.includes(readmeSection()));
});

test('Disclosure: ten concurrent first launches take the first-run marker once, so one launch prints the first-run notice', async (t) => {
  const root = join(makeTempDir(t), 'state');
  mkdirSync(root, { recursive: true });
  const script = `import { takeFirstRunNotice } from ${JSON.stringify(pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'launch.mjs')).href)}; process.stdout.write(takeFirstRunNotice(process.argv[1]) ? 'notice' : 'none');`;
  const runs = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve) => execFile(process.execPath, ['--input-type=module', '-e', script, root], (error, stdout) => resolve(error ? `error ${error.message}` : stdout)))));
  assert.deepEqual(runs.toSorted(), ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'notice']);
  assert.deepEqual(readdirSync(join(root, 'notices')), [`first-run-${catalogueVersion()}.json`]);
});
