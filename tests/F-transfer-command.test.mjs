// SPDX-License-Identifier: Apache-2.0
/** @file Checks the `transfer` subcommand: its argument rules, the preview through the companion, the confirm wait slice and the transfer command body. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { text as disclosureText } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { createLedgerRecord, pendingPaths } from '../plugins/agy/scripts/lib/state-transfers.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { assistantLine, commandLine, fakeConfigDir, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { FAKE_AGY, PLUGIN_ROOT, REPO_ROOT, makeTempDir, runNode } from './helpers.mjs';

const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
const SESSION = '11111111-1111-4111-8111-111111111111';
const SECRET_WORDS = 'zebra-umbrella-quartz';

const setup = (t) => {
  const base = makeTempDir(t);
  const config = fakeConfigDir(base);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const transcript = writeTranscript(config.projectsDir, repo, `${SESSION}.jsonl`, [
    userLine(1, `Build it. ${SECRET_WORDS}`),
    assistantLine(2, 'Built.'),
    commandLine(3, '/agy:transfer'),
  ]);
  const record = join(base, 'agy-calls');
  // WHY: the launch gate needs an agy candidate; the record of the fake shows that the preview never starts it.
  const env = { ...process.env, HOME: base, FAKE_AGY_RECORD: record, AGYCC_AGY_PATH: FAKE_AGY };
  delete env.CLAUDE_CODE_SESSION_ID;
  return { base, config, repo, transcript, record, env };
};

const companion = (context, rawArgs, extra = []) =>
  runNode(COMPANION, ['transfer', '--state-root', context.config.stateRoot, '--session', SESSION, '--args', rawArgs, ...extra], { cwd: context.repo, env: context.env });

test('the companion previews through --source and prints counts and the file path, never transcript text, and starts no agy', (t) => {
  const context = setup(t);
  const result = companion(context, `--source ${context.transcript}`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.startsWith('# Transfer preview\n'));
  assert.ok(!result.stdout.includes(SECRET_WORDS));
  const path = result.stdout.match(/^Full handoff, exactly as agy receives it: (.+)$/m)[1];
  assert.ok(readFileSync(path, 'utf8').includes(SECRET_WORDS));
  assert.match(result.stdout, /Your answer is a policy gate, not a security boundary\./);
  assert.equal(existsSync(context.record), false);
});

test('the argument rules refuse confirm ids outside the raw arguments, mixed forms and stray tokens', (t) => {
  const context = setup(t);
  const id = 'a'.repeat(32);
  const cases = [
    companion(context, '', ['--confirm', id]),
    companion(context, `--confirm ${id} --fresh`),
    companion(context, `--confirm ${id} --discard ${id}`),
    companion(context, `--discard ${id} --source /x.jsonl`),
    companion(context, 'stray'),
  ];
  for (const result of cases) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^usage_error: /, result.stdout);
  }
});

const DRIVER = join(REPO_ROOT, 'tests', 'fixtures', 'state', 'F-transfer-driver.mjs');

const drive = (context, raw, extra = {}) =>
  runNode(DRIVER, [JSON.stringify({ 'state-root': context.config.stateRoot, session: SESSION, args: raw, ...extra })], {
    cwd: context.repo,
    env: { ...context.env, BASH_DEFAULT_TIMEOUT_MS: '21000' },
  });

const transferIdOf = (output) => output.match(/^Transfer: ([0-9a-f]{32})/m)[1];
const firstNotice = `${disclosureText('first-run').trim()}\n\n`;

test('the confirm line with --wait prints the transfer result of a finished seed job, and the discard removes the pending files', (t) => {
  const context = setup(t);
  const first = drive(context, '');
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const confirmed = drive(context, `--confirm ${transferIdOf(first.stdout)}`, { wait: true });
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.ok(confirmed.stdout.startsWith(firstNotice));
  assert.match(confirmed.stdout.slice(firstNotice.length), /^# Transfer\nOutcome: completed   Class: none   Job: seed-cmd-\d+-1\n/);
  const lines = confirmed.stdout.split('\n');
  const markers = lines.filter((line) => /^(?:BEGIN|END) AGY OUTPUT\b/.test(line));
  assert.match(markers.join('\n'), /^BEGIN AGY OUTPUT ([0-9a-f]{16})\nEND AGY OUTPUT \1$/);
  assert.notEqual(markers[0].slice('BEGIN AGY OUTPUT '.length), '0123456789abcdef');
  assert.ok(lines.slice(lines.indexOf(markers[0]) + 1, lines.indexOf(markers[1])).includes('Seeded the conversation.'));
  const again = drive(context, `--confirm ${transferIdOf(first.stdout)}`, { wait: true });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /^transfer_used: /);
  const second = drive(context, '');
  const discarded = drive(context, `--discard ${transferIdOf(second.stdout)}`);
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.match(discarded.stdout, /discarded: nothing was sent/);
  const third = drive(context, '');
  const started = drive(context, `--confirm ${transferIdOf(third.stdout)}`);
  assert.match(started.stdout, /^Agy transfer seed job seed-cmd-\d+-1 started in the background\.\nCheck it with: status --args 'seed-cmd-\d+-1'\n$/);
});

test('a confirm whose seed job is still running waits one slice and names the line that continues the wait', (t) => {
  const context = setup(t);
  const first = drive(context, '');
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const started = Date.now();
  const waited = runNode(DRIVER, [JSON.stringify({ 'state-root': context.config.stateRoot, session: SESSION, args: `--confirm ${transferIdOf(first.stdout)}`, wait: true })], {
    cwd: context.repo,
    env: { ...context.env, BASH_DEFAULT_TIMEOUT_MS: '21000', F_DRIVER_RUNNING: '1' },
  });
  assert.equal(waited.status, 0, waited.stderr);
  assert.ok(waited.stdout.startsWith(firstNotice));
  assert.match(waited.stdout.slice(firstNotice.length), /^Agy transfer seed job (seed-cmd-\d+-1) started\.\nStill running after \d+ s\.\nNext: status \1 --wait --timeout-ms \d+ --poll-interval-ms 2000\n$/);
  assert.ok(Date.now() - started < 15_000);
});

test('a waiting transfer confirm reports when its seed job folder vanishes', (t) => {
  const context = setup(t);
  const first = drive(context, '');
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const waited = drive({ ...context, env: { ...context.env, F_DRIVER_RUNNING: 'vanish' } }, `--confirm ${transferIdOf(first.stdout)}`, { wait: true });
  assert.equal(waited.status, 1, waited.stderr || waited.stdout);
  assert.equal(waited.stdout, '');
  assert.match(waited.stderr, /^usage_error: The record of job seed-cmd-\d+-1 no longer exists\. A retention limit or a removal by hand took it, so its result cannot be shown\.\n$/);
});

test('transfer JSON, ledger reuse and refusal leave the notice for the next fresh text confirm', (t) => {
  const context = setup(t);
  const stateRoot = context.config.stateRoot;
  const notices = join(stateRoot, 'notices');
  const workspace = workspaceKey(context.repo);
  const nextPreview = (args = '') => {
    const result = drive(context, args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return transferIdOf(result.stdout);
  };
  const first = nextPreview();
  const second = nextPreview();
  const pending = JSON.parse(readFileSync(pendingPaths(stateRoot, workspace.key, first).record, 'utf8'));
  const started = drive(context, `--confirm ${first}`, { json: true });
  assert.equal(started.status, 0, started.stderr || started.stdout);
  const { job } = JSON.parse(started.stdout);
  assert.match(job.id, /^seed-cmd-/);
  assert.equal(existsSync(notices), false);

  const at = new Date().toISOString();
  assert.ok(createLedgerRecord(stateRoot, workspace.key, {
    schemaVersion: pending.schemaVersion,
    key: pending.ledgerKey,
    number: pending.ledgerNumber + 1,
    sourceSessionId: pending.sourceSessionId,
    sourcePath: pending.sourcePath,
    workspaceRoot: workspace.root,
    conversationId: '00000000-0000-4000-8000-0000000000aa',
    handoffEnd: pending.handoffEnd,
    payloadDigest: pending.payloadDigest,
    agyVersion: '1.5.25',
    seedJobId: job.id,
    consentedAt: at,
    createdAt: at,
  }));
  const refused = drive(context, `--confirm ${first}`);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^transfer_used: /);
  const reused = drive(context, `--confirm ${second}`);
  assert.equal(reused.status, 0, reused.stderr);
  assert.match(reused.stdout, /00000000-0000-4000-8000-0000000000aa/);
  assert.ok(!reused.stdout.includes(firstNotice));
  assert.equal(existsSync(notices), false);

  const firstText = drive(context, `--confirm ${nextPreview('--fresh')}`);
  assert.equal(firstText.status, 0, firstText.stderr);
  assert.ok(firstText.stdout.startsWith(`${firstNotice}Agy transfer seed job `));
  const laterText = drive(context, `--confirm ${nextPreview('--fresh')}`);
  assert.equal(laterText.status, 0, laterText.stderr);
  assert.match(laterText.stdout, /^Agy transfer seed job /);
});

test('the transfer body is user-only, names one rule for transfer, status and result, and holds the body rules', () => {
  const body = readFileSync(join(PLUGIN_ROOT, 'commands', 'transfer.md'), 'utf8');
  assert.match(body, /^disable-model-invocation: true$/m);
  const rules = body.match(/^ {2}- Bash\(.+\)$/gm);
  assert.deepEqual(
    rules.map((rule) => rule.match(/"\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/agy-companion\.mjs" (\w+) \*\)$/)[1]),
    ['transfer', 'status', 'result'],
  );
  for (const sentence of [
    'If the shell cannot find node, tell the user to run /agy:setup. If node cannot find the companion script, tell the user to start a new Claude Code session, because the plugin was updated or removed.',
    'Run each companion line exactly as written, with no cd, pipe, redirect or prefix.',
    'When an output starts with `sandbox_retry`, show it and stop. Do not run the line again, and never with the sandbox disabled',
    'When the output arrives as a file path with a preview, read the whole file, then present it.',
  ]) {
    assert.ok(body.includes(sentence), sentence);
  }
  assert.match(body, /moved to the background/);
  assert.match(body, /stopped at its timeout/);
  assert.match(body, /status --state-root '\$\{CLAUDE_PLUGIN_DATA\}\/state' --session '\$\{CLAUDE_SESSION_ID\}' --args '<job-id>'\n/);
  assert.equal((body.match(/AskUserQuestion/g) ?? []).length, 1);
  assert.match(body, /--args-file '<file>'/);
  assert.match(body, /\/agy:transfer --confirm <transfer-id>/);
  assert.doesNotMatch(body, /^!/m);
});
