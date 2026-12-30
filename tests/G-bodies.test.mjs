// SPDX-License-Identifier: Apache-2.0
/** @file Checks command body rules and the companion call that waits for a background job. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BASE_MS, SESSIONS, jobIdOf, makeViewRoot, resultRecord, runView, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';

const COMPANION = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs"';
const STATE = "--state-root '${CLAUDE_PLUGIN_DATA}/state'";
const FIXED = `${STATE} --session '\${CLAUDE_SESSION_ID}'`;
const SENTENCES = [
  'If the shell cannot find node, tell the user to run /agy:setup. If node cannot find the companion script, tell the user to start a new Claude Code session, because the plugin was updated or removed.',
  'Run each companion line exactly as written, with no cd, pipe, redirect or prefix.',
  "When an output starts with `sandbox_retry`, show it and stop. Do not run the line again, and never with the sandbox disabled: that choice belongs to the user's own settings.",
];
const BODIES = ['setup', 'rescue', 'transfer', 'review', 'adversarial-review', 'status', 'result', 'cancel'];
const LONG_OUTPUT = 'When the output arrives as a file path with a preview, read the whole file, then present it.';

const body = (name) => readFileSync(join(PLUGIN_ROOT, 'commands', `${name}.md`), 'utf8');
const allowed = (text) => [...text.split('---')[1].matchAll(/^ {2}- (Bash\(.+\))$/gm)].map((match) => match[1]);
const bashBlocks = (text) => [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)];
const injectLines = (text) => text.split('\n').filter((line) => line.startsWith('!`'));
const step = (text, number) => text.split('\n').find((line) => line.startsWith(`${number}. `)) ?? '';

test('Body rules: no command body and no agent asks for a second run outside the sandbox, or gags the host', () => {
  const texts = [...BODIES.map((name) => [name, body(name)]), ['agy-rescue', readFileSync(join(PLUGIN_ROOT, 'agents', 'agy-rescue.md'), 'utf8')]];
  for (const [name, text] of texts) {
    assert.match(text, /When an output starts with `sandbox_retry`, (?:show it|return the outputs so far) and stop\. Do not run the line again, and never with the sandbox disabled/, name);
    assert.doesNotMatch(text, /once more, unchanged|run it again with the sandbox|dangerouslyDisableSandbox/, name);
    assert.doesNotMatch(text, /no other text|no commentary|say nothing/i, `${name} leaves announcements to the host`);
  }
});

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// WHY: a `*` of a Bash permission rule matches any text, and every other character matches itself.
const ruleMatches = (rule, line) => new RegExp(`^${rule.split('*').map(literal).join('.*')}$`, 's').test(line);

test('every command and agent line starts the companion and passes the state root for its action', () => {
  const agent = readFileSync(join(PLUGIN_ROOT, 'agents', 'agy-rescue.md'), 'utf8');
  for (const [name, text] of [...BODIES.map((name) => [name, body(name)]), ['agy-rescue', agent]]) {
    const fenced = bashBlocks(text).flatMap(([, block]) => block.trimEnd().split('\n'));
    const injected = injectLines(text).map((line) => {
      assert.match(line, /^!`[^`]+`$/, name);
      return line.slice(2, -1);
    });
    const plainStart = new RegExp(`^${literal(COMPANION)} ([a-z-]+) ${literal(STATE)}(?: |$)`);
    const injectStart = new RegExp(`^${literal(COMPANION)} (${name}) --inject ${literal(STATE)}(?: |$)`);
    assert.ok(fenced.length > 0, name);
    const actions = [...fenced.map((line) => {
      assert.match(line, plainStart, name);
      assert.doesNotMatch(line, /(?:^| )--inject(?: |$)/, name);
      return plainStart.exec(line)[1];
    }), ...injected.map((line) => {
      assert.ok(name === 'status' || name === 'result', name);
      assert.match(line, injectStart, name);
      return injectStart.exec(line)[1];
    })];
    assert.ok(actions.every((action) => action !== 'worker' && action !== 'reap'), name);
    if (name === 'agy-rescue') {
      assert.doesNotMatch(text.split('---')[1], /^allowed-tools:/m);
    } else {
      const rules = allowed(text);
      assert.deepEqual(rules.slice().sort(), [...new Set(actions)].map((action) => `Bash(${COMPANION} ${action} *)`).sort(), name);
      for (const line of [...fenced, ...injected]) assert.equal(rules.filter((rule) => ruleMatches(rule.slice(5, -1), line)).length, 1, line);
    }
  }
});

for (const name of ['review', 'adversarial-review', 'rescue']) {
  test(`${name} asks the host to wait for a background job`, () => {
    const text = body(name);
    const commands = bashBlocks(text).flatMap((block) =>
      block[1].trimEnd().split('\n').map((line) => ({ line: line.trim(), blockAt: block.index })));
    const waits = [...commands, ...injectLines(text).map((line) => ({ line: line.slice(2, -1) }))]
      .filter(({ line }) => /(?:^|\s)--until-end(?:\s|$)/.test(line));
    assert.equal(waits.length, 1, 'exactly one command line has --until-end');
    const [{ line, blockAt }] = waits;
    const status = `${COMPANION} status ${FIXED} --args '<job-id>'`;
    assert.match(line, new RegExp(`^${literal(status)}\\s+(?:--wait\\s+--until-end|--until-end\\s+--wait)$`),
      'wait with status for the quoted job id');
    assert.notEqual(blockAt, undefined, 'the background wait is in a Bash block');

    const paragraph = text.slice(0, blockAt).trimEnd().split(/\n[ \t]*\n/).at(-1).replace(/\s+/g, ' ');
    assert.match(paragraph, /, start (?:the line below|this line) once\b/, 'start the wait once');
    assert.match(paragraph, /\bwith the Bash tool and `run_in_background: true`/, 'use the Bash background setting');
    assert.match(paragraph, /\band end your turn\b/, 'end the turn after starting the wait');
    assert.match(paragraph, /\bWhen the host reports that the line ended, read its whole output and show the (?:review|result) in it\b/,
      'read and show the whole output when the host reports completion');
    assert.match(paragraph, /\bWhere the host runs no command in the background, leave the line out\b/, 'omit the wait without background support');

    if (name === 'rescue') {
      assert.match(paragraph, /\bWhen the ticket output shows `Wait: no, the job runs in the background`/,
        'the rescue ticket selects the background wait');
    } else {
      assert.match(paragraph, /\bAfter a background launch,/, 'the background launch selects the wait');
      const launch = commands.find(({ line }) => line.startsWith(`${COMPANION} ${name} `) && /\s--background$/.test(line));
      assert.ok(launch && launch.blockAt < blockAt, 'the background launch precedes the wait');
    }
  });
}

test('the companion accepts status --wait with --until-end', (t) => {
  const root = makeViewRoot(t);
  const id = jobIdOf('task', BASE_MS);
  writeJob(root, {
    id, kind: 'task', sessionId: SESSIONS.a, createdMs: BASE_MS,
    state: { state: 'completed', phase: 'done' }, result: resultRecord(id, 'task'),
  });
  const run = runView(root, ['status', '--state-root', root.stateRoot, '--session', SESSIONS.a, '--args', id, '--wait', '--until-end']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^# Agy Result$/m);
});

test('README: the documented ask rule covers each ticket line with --write and no other line of the bodies', () => {
  const readme = readFileSync(join(PLUGIN_ROOT, '..', '..', 'README.md'), 'utf8');
  const rule = readme.match(/The ask rule `Bash\((.+?)\)` makes it ask/)[1];
  const texts = [...BODIES.map(body), readFileSync(join(PLUGIN_ROOT, 'agents', 'agy-rescue.md'), 'utf8')];
  const lines = texts.flatMap((text) => text.split('\n').filter((line) => line.startsWith('node ')));
  const tickets = lines.filter((line) => line.includes(' task-ticket '));
  assert.equal(tickets.length, 2, 'the rescue body and the subagent mint tickets');
  for (const line of tickets) {
    for (const flags of ['--write', '--resume --write', '--write --fresh']) assert.ok(ruleMatches(rule, `${line} ${flags}`), `${line} ${flags}`);
    assert.ok(!ruleMatches(rule, `${line} --resume`));
  }
  for (const line of lines.filter((one) => !tickets.includes(one))) assert.ok(!ruleMatches(rule, line), line);
});

test('Body rules: every view body holds the shared sentences and one pre-approval rule for its own subcommand', () => {
  for (const name of ['status', 'result', 'cancel']) {
    const text = body(name);
    for (const sentence of SENTENCES) assert.ok(text.includes(sentence), `${name}: ${sentence}`);
    assert.deepEqual(allowed(text), [`Bash(${COMPANION} ${name} *)`], name);
    assert.ok(text.includes(`${COMPANION} ${name} ${FIXED} --args '$ARGUMENTS'`), `${name} keeps its fixed line`);
    assert.match(text, /single quote, run no line/, `${name} stops on a single quote`);
  }
});

test('Body rules: the six rules of the status body, the Notices line in rule 3 and the move rule in rule 5', () => {
  const text = body('status');
  assert.match(step(text, 1), /arguments are empty and the injected text is a status report, use that text as the output/);
  assert.match(step(text, 2), /^2\. When the output ends with a `Next:` line, run the second line\. Fill in the job id, the `--timeout-ms` value and the `--poll-interval-ms` value of that line\. Repeat while the output ends with one\. When a `--json` output holds `"sliceEnded":true`, do the same with its `remainingMs` value/);
  assert.match(step(text, 3), /Keep the columns Job, Kind, Status, Phase, Elapsed, Quiet, Last step, Subagents, Conversation, Summary and Actions\./);
  assert.match(step(text, 3), /Keep the other-session line and every Notices line below it\./);
  assert.match(step(text, 4), /verbatim and condense nothing/);
  assert.match(step(text, 5), /moved to the background/);
  assert.match(step(text, 5), /stopped at its timeout/);
  assert.match(step(text, 5), /run the third line once with the job id/);
  assert.equal(step(text, 6), `6. ${LONG_OUTPUT}`);
  assert.ok(text.includes(`${COMPANION} status ${FIXED} --args '<job-id>' --wait --timeout-ms <remaining-ms> --poll-interval-ms <poll-ms>`));
  assert.ok(text.includes(`${COMPANION} status ${FIXED} --args '<job-id>'\n`));
});

test('Body rules: the result body uses the injected text only for a result report and reads a long output from its file', () => {
  const text = body('result');
  assert.match(step(text, 1), /arguments are empty and the injected text is a result report, use that text as the output\. A result report starts with the line `Newest finished job:`\./);
  assert.match(step(text, 2), /whole delegate block, every file path and line number and every follow-up command/);
  assert.ok(text.includes(LONG_OUTPUT));
  assert.match(text, /Do not fix issues/);
});

test('Inject form: only the status and result bodies hold a ! line, one argument-free line with --inject each', () => {
  assert.deepEqual(injectLines(body('status')), [`!\`${COMPANION} status --inject ${FIXED}\``]);
  assert.deepEqual(injectLines(body('result')), [`!\`${COMPANION} result --inject ${FIXED}\``]);
  assert.deepEqual(injectLines(body('cancel')), []);
  for (const name of ['status', 'result']) assert.doesNotMatch(injectLines(body(name))[0], /ARGUMENTS|--args/);
});

test('Inject form under policies: a policy text or a state root error leads the body to the fixed line', () => {
  for (const name of ['status', 'result']) {
    const first = step(body(name), 1);
    assert.match(first, /A text that a policy put in place of the injected line is no (status|result) report/, name);
    assert.match(first, /error text such as `invalid_state_root`; run the (first|result) line then\./, name);
  }
});
