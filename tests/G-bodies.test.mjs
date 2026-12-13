// SPDX-License-Identifier: Apache-2.0
/** @file Checks the status, result and cancel command bodies statically: their lines, their rules and their pre-approval rules. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLUGIN_ROOT } from './helpers.mjs';

const LAUNCHER = 'node "${CLAUDE_PLUGIN_DATA}/launcher/agy-launcher.mjs" "${CLAUDE_PLUGIN_ROOT}"';
const FIXED = "--state-root '${CLAUDE_PLUGIN_DATA}/state' --session '${CLAUDE_SESSION_ID}'";
const SENTENCES = [
  'If the shell cannot find node, or node cannot find the stable launcher, tell the user to run /agy:setup.',
  'Run each companion line exactly as written, with no cd, pipe, redirect or prefix.',
  'When the output starts with `sandbox_retry`, run the same line once more, unchanged, with the sandbox disabled.',
  'When that output starts with `sandbox_retry` again, show it and stop.',
];
const LONG_OUTPUT = 'When the output arrives as a file path with a preview, read the whole file, then present it.';

const body = (name) => readFileSync(join(PLUGIN_ROOT, 'commands', `${name}.md`), 'utf8');
const allowed = (text) => [...text.split('---')[1].matchAll(/^ {2}- (Bash\(.+\))$/gm)].map((match) => match[1]);
const injectLines = (text) => text.split('\n').filter((line) => line.startsWith('!`'));
const step = (text, number) => text.split('\n').find((line) => line.startsWith(`${number}. `)) ?? '';

test('Body rules: every view body holds the four sentences and one pre-approval rule for its own subcommand', () => {
  for (const name of ['status', 'result', 'cancel']) {
    const text = body(name);
    for (const sentence of SENTENCES) assert.ok(text.includes(sentence), `${name}: ${sentence}`);
    assert.deepEqual(allowed(text), [`Bash(${LAUNCHER} ${name} *)`], name);
    assert.ok(text.includes(`${LAUNCHER} ${name} ${FIXED} --args '$ARGUMENTS'`), `${name} keeps its fixed line`);
    assert.match(text, /single quote, run no line/, `${name} stops on a single quote`);
  }
});

test('Body rules: the six rules of the status body, the Notices line in rule 3 and the move rule in rule 5', () => {
  const text = body('status');
  assert.match(step(text, 1), /arguments are empty and the injected text is a status report, use that text as the output/);
  assert.match(step(text, 2), /^2\. When the output ends with a `Next:` line, run the second line\. Fill in the job id, the `--timeout-ms` value and the `--poll-interval-ms` value of that line\. Repeat while the output ends with one\.$/);
  assert.match(step(text, 3), /Keep the columns Job, Kind, Status, Phase, Elapsed, Quiet, Last step, Subagents, Conversation, Summary and Actions\./);
  assert.match(step(text, 3), /Keep the other-session line and every Notices line below it\./);
  assert.match(step(text, 4), /verbatim and condense nothing/);
  assert.match(step(text, 5), /moved to the background/);
  assert.match(step(text, 5), /stopped at its timeout/);
  assert.match(step(text, 5), /run the third line once with the job id/);
  assert.equal(step(text, 6), `6. ${LONG_OUTPUT}`);
  assert.ok(text.includes(`${LAUNCHER} status ${FIXED} --args '<job-id>' --wait --timeout-ms <remaining-ms> --poll-interval-ms <poll-ms>`));
  assert.ok(text.includes(`${LAUNCHER} status ${FIXED} --args '<job-id>'\n`));
});

test('Body rules: the result body uses the injected text only for a result report and reads a long output from its file', () => {
  const text = body('result');
  assert.match(step(text, 1), /arguments are empty and the injected text is a result report, use that text as the output\. A result report starts with the line `Newest finished job:`\./);
  assert.match(step(text, 2), /whole delegate block, every file path and line number and every follow-up command/);
  assert.ok(text.includes(LONG_OUTPUT));
  assert.match(text, /Do not fix issues/);
});

test('Inject form: only the status and result bodies hold a ! line, one argument-free line with --inject each', () => {
  assert.deepEqual(injectLines(body('status')), [`!\`${LAUNCHER} status --inject ${FIXED}\``]);
  assert.deepEqual(injectLines(body('result')), [`!\`${LAUNCHER} result --inject ${FIXED}\``]);
  assert.deepEqual(injectLines(body('cancel')), []);
  for (const name of ['status', 'result']) assert.doesNotMatch(injectLines(body(name))[0], /ARGUMENTS|--args/);
});

test('Inject form under policies: a policy text or a launcher error text leads the body to the fixed line', () => {
  for (const name of ['status', 'result']) {
    const first = step(body(name), 1);
    assert.match(first, /A text that a policy put in place of the injected line is no (status|result) report/, name);
    assert.match(first, /error text such as `launcher_unregistered`; run the (first|result) line then\./, name);
  }
});
