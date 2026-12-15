// SPDX-License-Identifier: Apache-2.0
/** @file Checks the `transfer` subcommand: its argument rules, the preview through the companion, the confirm wait slice and the transfer command body. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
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
  assert.equal(result.status, 0, result.stderr);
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
    assert.match(result.stderr, /^usage_error: /);
  }
});

const DRIVER = join(REPO_ROOT, 'tests', 'fixtures', 'state', 'F-transfer-driver.mjs');

const drive = (context, raw, extra = {}) =>
  runNode(DRIVER, [JSON.stringify({ 'state-root': context.config.stateRoot, session: SESSION, args: raw, ...extra })], {
    cwd: context.repo,
    env: { ...context.env, BASH_DEFAULT_TIMEOUT_MS: '21000' },
  });

const transferIdOf = (output) => output.match(/^Transfer: ([0-9a-f]{32})/m)[1];

test('the confirm line with --wait prints the transfer result of a finished seed job, and the discard removes the pending files', (t) => {
  const context = setup(t);
  const first = drive(context, '');
  assert.equal(first.status, 0, first.stderr);
  const confirmed = drive(context, `--confirm ${transferIdOf(first.stdout)}`, { wait: true });
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.match(confirmed.stdout, /^# Transfer\nOutcome: completed   Class: none   Job: seed-cmd-\d+-1\n/);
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
  const started = Date.now();
  const waited = runNode(DRIVER, [JSON.stringify({ 'state-root': context.config.stateRoot, session: SESSION, args: `--confirm ${transferIdOf(first.stdout)}`, wait: true })], {
    cwd: context.repo,
    env: { ...context.env, BASH_DEFAULT_TIMEOUT_MS: '21000', F_DRIVER_RUNNING: '1' },
  });
  assert.equal(waited.status, 0, waited.stderr);
  assert.match(waited.stdout, /^Agy transfer seed job (seed-cmd-\d+-1) started\.\nStill running after \d+ s\.\nNext: status \1 --wait --timeout-ms \d+ --poll-interval-ms 2000\n$/);
  assert.ok(Date.now() - started < 15_000);
});

test('the transfer body is user-only, names one rule for transfer, status and result, and holds the body rules', () => {
  const body = readFileSync(join(PLUGIN_ROOT, 'commands', 'transfer.md'), 'utf8');
  assert.match(body, /^disable-model-invocation: true$/m);
  const rules = body.match(/^ {2}- Bash\(.+\)$/gm);
  assert.deepEqual(
    rules.map((rule) => rule.match(/"\$\{CLAUDE_PLUGIN_ROOT\}" (\w+) \*\)$/)[1]),
    ['transfer', 'status', 'result'],
  );
  for (const sentence of [
    'If the shell cannot find node, or node cannot find the stable launcher, tell the user to run /agy:setup.',
    'Run each companion line exactly as written, with no cd, pipe, redirect or prefix.',
    'When the output starts with `sandbox_retry`, run the same line once more, unchanged, with the sandbox disabled.',
    'When that output starts with `sandbox_retry` again, show it and stop.',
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
