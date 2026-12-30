// SPDX-License-Identifier: Apache-2.0
/** @file Checks the disclosure catalogue: stored versions, rendering, egress consent points, the brand and legal rules, and the README section. */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { acceptedVersions, catalogueVersion, entries, readmeSection, text, version } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { PLUGIN_ROOT, REPO_ROOT, makeTempDir } from './helpers.mjs';

const hash16 = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const EGRESS_CLASSES = ['review', 'rescue', 'gate', 'seed', 'probe', 'setup-probes'];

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

test('the rescue and setup egress rows disclose starts by the user or by Claude', () => {
  for (const [id, consentPoint] of [
    ['egress.rescue', '`/agy:rescue` or the `agy:agy-rescue` subagent, started by you or by Claude without a typed command, under your Claude Code permission rules'],
    ['egress.gate', '`/agy:setup --enable-review-gate` in that repository, run by you or by Claude, bound to a version of the gate disclosure that this plugin accepts'],
    ['egress.setup-probes', '`/agy:setup`, run by you or by Claude'],
  ]) {
    assert.equal(entries().find((entry) => entry.id === id)?.consentPoint, consentPoint, id);
  }
});

test('the review gate disclosure retains the version stored in existing consents', () => {
  assert.deepEqual(acceptedVersions('gate'), ['1f7b476ab7b23f1f', '0cafb5731c222471', '7f366cc179ae56e4']);
  assert.equal(new Set(acceptedVersions('gate')).size, 3);
  for (const entry of entries()) {
    const accepted = acceptedVersions(entry.id);
    assert.ok(Object.isFrozen(accepted), entry.id);
    if (entry.id !== 'gate') assert.deepEqual(accepted, [entry.version], entry.id);
  }
  assert.throws(() => acceptedVersions('no-such-text'), /no text/);
});

test('text fills the parameters, ends with a line break and refuses a missing value', () => {
  const gate = text('gate', { WORKSPACE_ROOT: '/repo', POLICY: 'block' });
  assert.ok(gate.startsWith('Review gate on for /repo. Failure policy: block.\n'));
  assert.ok(gate.endsWith('\n'));
  assert.equal(gate.split('\n')[3], "Each review sends the edits unmasked, a masked copy of Claude's last message and the files that agy reads to Google. It can also search the web, read web pages and, on macOS with agy 1.5.32 or later, run sandboxed commands that read files outside the repository and environment values and can write temporary and cache folders; searches, page requests and command network can carry your edits, Claude's last message or what agy reads to other services and sites.");
  assert.equal(gate.split('\n')[5], 'Each review costs one to three permissions probes and one agy turn, and Claude waits up to 12 minutes at Stop.');
  assert.deepEqual(entries().find((entry) => entry.id === 'gate').params, ['WORKSPACE_ROOT', 'POLICY']);
  assert.throws(() => text('gate', { POLICY: 'block' }), /WORKSPACE_ROOT/);
  assert.throws(() => text('no-such-text'), /no text/);
  assert.equal(version('transfer'), hash16(entries().find((entry) => entry.id === 'transfer').template));
});

test('the transfer disclosure names the hook risk, the unmapped-tool residual and the policy-gate residual', () => {
  const transfer = text('transfer');
  assert.match(transfer, /Repository hooks and MCP server commands run with your rights/);
  assert.equal(transfer.split('\n')[3], 'The seed profile denies every permission action that agy documents. A step outside them, such as a web search, fails the seed only after it ran.');
  assert.match(transfer, /policy gate, not a security boundary/);
  assert.equal(transfer.trimEnd().split('\n').length, 7);
});

test('the egress rows and disclosures name web searches and their permission limits', () => {
  for (const id of ['egress.review', 'egress.rescue']) {
    assert.match(text(id), /web searches and their results/, id);
  }
  assert.match(text('egress.gate'), /\| As for a review\. \|/);
  for (const id of ['transfer', 'egress.seed', 'readme.seed-profile']) {
    assert.match(text(id), /such as a web search/, id);
  }
  const webReads = text('readme.web-reads');
  assert.match(webReads, /agy documents no permission rule for searches/);
  assert.match(webReads, /read the web pages that your own `read_url` allow rules name; the plugin adds no web rule/);
});

test('the first-run notice has eight lines and discloses job permissions', () => {
  const lines = text('first-run').trimEnd().split('\n');
  assert.equal(lines.length, 8);
  assert.equal(lines[0], 'agy plugin: every job sends code and text to the Google Antigravity service.');
  assert.equal(lines[1], 'Reviews send the diff and the files that agy reads. A rescue, which Claude can also start on its own, sends the task and what agy reads and runs. It only reads unless the request asks for changes; a write rescue edits your files and runs commands as your own agy settings allow, also outside agy\'s sandbox where they say so. Commands can read files outside the repository and environment values. Every review, gate run and rescue can search the web and read the web pages that your agy rules allow. Reviews, gate runs and read-only rescues run commands only on macOS with agy 1.5.32 or later, where your agy settings already run commands unasked in its sandbox; such commands can write temporary and cache folders. Searches, page requests and command network can carry what a job sends or reads to other services and sites.');
  assert.equal(lines[2], "Claude can also run /agy:setup. Its review gate is off until setup turns it on for one repository; then it sends Claude's edits and a masked copy of Claude's last message. The update hold and the parallel limit apply to every repository.");
  assert.equal(lines[3], 'Transfer sends a masked copy of this Claude session after you read the preview and confirm.');
  assert.equal(lines[4], 'Runs load your Antigravity configuration and every customization of the repository. Repository hooks run with your rights.');
  assert.equal(lines[5], 'Google stores these as Antigravity Interactions under its terms, which state no retention period.');
  assert.equal(lines[6], 'agy keeps each conversation on this machine, and the plugin never deletes one.');
  assert.equal(lines[7], 'The plugin sends no telemetry of its own. The README section "What leaves your machine" lists every disclosure.');
});

test('the README items name the accepted residuals that the architect decided', () => {
  const ids = new Set(entries().map((entry) => entry.id));
  for (const id of ['readme.seed-profile', 'readme.import', 'readme.transfer-consent', 'readme.transcript-read', 'readme.repository-customizations', 'readme.telemetry']) {
    assert.ok(ids.has(id), id);
  }
  assert.ok(![...ids].some((id) => id.includes('cleanup')), 'no text offers to delete agy conversations');
  assert.match(text('readme.agy-retention'), /The plugin never deletes an agy conversation\./);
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
  assert.ok(text('egress.probe').startsWith('| permissions probes of each review, gate and seed job, and of a read-only rescue whose commands are on before the probe |'));
  assert.ok(text('readme.billing').endsWith('Each gate run costs one to three permissions probes and one agy turn.\n'));
});

test('the read-only commands disclosure covers overlapping or unresolved writable folders', () => {
  const commands = text('readme.read-only-commands');
  assert.ok(commands.includes('They run none when the workspace lies in or contains a temporary or cache folder, the plugin cannot resolve such a folder,'));
  assert.ok(commands.includes('only while your saved agy Tool Permission is `proceed-in-sandbox`'));
});

test('the README ends with the section exactly as the catalogue renders it', () => {
  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  const start = readme.indexOf('\n## What leaves your machine\n');
  assert.ok(start >= 0);
  assert.equal(readme.slice(start + 1), readmeSection());
});

test('ten concurrent marker claims return the first-run notice exactly once', async (t) => {
  const root = join(makeTempDir(t), 'state');
  mkdirSync(root, { recursive: true });
  const script = `import { takeFirstRunNotice } from ${JSON.stringify(pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'launch.mjs')).href)}; process.stdout.write(takeFirstRunNotice(process.argv[1]) ? 'notice' : 'none');`;
  const runs = await Promise.all(Array.from({ length: 10 }, () => new Promise((resolve) => execFile(process.execPath, ['--input-type=module', '-e', script, root], (error, stdout) => resolve(error ? `error ${error.message}` : stdout)))));
  assert.deepEqual(runs.toSorted(), ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'notice']);
  assert.deepEqual(readdirSync(join(root, 'notices')), [`first-run-${catalogueVersion()}.json`]);
});
