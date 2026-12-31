// SPDX-License-Identifier: Apache-2.0
/** @file Runs the walking skeleton, `review --wait` through the job runtime and the backend port, against the fake agy. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseNdjson, startNode } from './helpers.mjs';
import { COMPANION, alive, jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FORBIDDEN_FLAGS = ['--dangerously-skip-permissions', '--mode', '--continue', '-p'];

const reviewWait = (runtime, raw = '--wait') =>
  runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', raw]);

const onlyJob = (runtime) => {
  const dirs = jobDirs(runtime.stateRoot);
  assert.equal(dirs.length, 1);
  return dirs[0];
};

const delegateBlock = (stdout) => {
  const match = stdout.match(/^BEGIN AGY OUTPUT ([0-9a-f]+)\n([\s\S]*)\nEND AGY OUTPUT \1$/m);
  assert.ok(match, 'the output holds one delegate block with matching nonces');
  return { nonce: match[1], body: match[2] };
};

// WHY: the worker exits just after it writes the terminal state, so the census allows it a short bound.
const assertNoLeakedProcess = async (dir) => {
  const state = readJson(join(dir, 'state.json'));
  const launch = readJson(join(dir, 'launch.json'));
  assert.ok(await waitFor(() => !alive(launch.workerPid), 5000), 'the worker has exited');
  if (state.agy) assert.ok(await waitFor(() => !alive(state.agy.pid), 5000), 'agy has exited');
};

test('review --wait replays the SP-07 envelope to a completed review inside boundary markers', async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  const run = reviewWait(runtime);
  assert.equal(run.status, 0, run.stderr);
  const dir = onlyJob(runtime);

  const result = readJson(join(dir, 'result.json'));
  assert.deepEqual(result.outcome, { state: 'completed', failureClass: null, schemaErrors: [] });
  assert.equal(result.review.verdict, 'needs-attention');
  assert.deepEqual(
    result.review.findings.map((finding) => [finding.severity, finding.file, finding.line_start]),
    [['high', 'src/calc.js', 5], ['medium', 'src/calc.js', 4]],
  );
  assert.equal(result.review.next_steps.length, 3);
  assert.equal(result.facts.decodeFailures, 0);
  assert.equal(result.facts.unknownEvents, 0);
  assert.equal(readJson(join(dir, 'state.json')).state, 'completed');

  const events = parseNdjson(readFileSync(join(dir, 'events.ndjson'), 'utf8'));
  assert.equal(events.length, 8);
  assert.ok(events.every((entry) => entry.event));
  assert.equal(events.filter((entry) => entry.event.kind === 'step' && entry.event.stepType === 'finish').length, 1);

  const { body } = delegateBlock(run.stdout);
  assert.match(body, /^Verdict: needs-attention$/m);
  assert.ok(body.indexOf('(src/calc.js:5)') < body.indexOf('(src/calc.js:4)'), 'the high finding comes first');
  assert.match(body, /^- \[high\] .+\(src\/calc\.js:5\)$/m);
  assert.match(body, /^- \[medium\] .+\(src\/calc\.js:4\)$/m);
  assert.equal(body.split('Next steps:\n')[1].split('\n').filter((line) => line.startsWith('- ')).length, 3);
  assert.match(body.match(/^Conversation: (\S+)/m)[1], CONVERSATION_ID);

  await assertNoLeakedProcess(dir);
  assert.deepEqual(readdirSync(runtime.home), [], 'the run writes nothing into HOME');
});

test('the stream argv holds the print-mode flags and no prompt, and stdin holds one user event', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  assert.equal(reviewWait(runtime).status, 0);
  const calls = parseNdjson(readFileSync(join(runtime.record, 'calls.ndjson'), 'utf8'));
  const stream = calls.find((call) => call.kind === 'stream');
  assert.ok(calls.findIndex((call) => call.kind === 'version') < calls.indexOf(stream), 'agy --version runs before the spawn');
  const pairs = ['--input-format', '--output-format'].map((flag) => stream.argv[stream.argv.indexOf(flag) + 1]);
  assert.deepEqual(pairs, ['stream-json', 'stream-json']);
  for (const flag of ['--settings', '--json-schema', '--disable-slash-commands', '--log-file', '--print-timeout']) {
    assert.ok(stream.argv.includes(flag), flag);
  }
  for (const flag of FORBIDDEN_FLAGS) assert.ok(!stream.argv.includes(flag), flag);
  assert.ok(stream.argv.every((arg) => !arg.includes('review code changes')), 'argv holds no prompt text');
  const stdin = parseNdjson(stream.stdin);
  assert.equal(stdin.length, 1);
  assert.equal(stdin[0].event, 'user');
  assert.match(stdin[0].message.content, /^You review code changes/);
  assert.doesNotMatch(stdin[0].message.content, /SPDX|Adapted from a reference plugin/);
  assert.equal(stream.cwd, runtime.repo);
});

test('the result subcommand renders the stored review again with a fresh nonce', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  const first = reviewWait(runtime);
  const jobId = onlyJob(runtime).split(/[\\/]/).pop();
  const again = runCompanion(runtime, ['result', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', jobId]);
  assert.equal(again.status, 0, again.stderr);
  assert.notEqual(delegateBlock(again.stdout).nonce, delegateBlock(first.stdout).nonce);
  assert.equal(delegateBlock(again.stdout).body, delegateBlock(first.stdout).body);
  const newest = runCompanion(runtime, ['result', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '', '--json']);
  assert.equal(JSON.parse(newest.stdout).job.id, jobId);
});

test('the SP-05 denials end the job failed with soft_denied, and the conversation id is stored before the result', async (t) => {
  // WHY: the SP-05 recording ran without a schema, so the review mode of the fake echoes the sent schema in init, as agy does.
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-denied-sp05', extra: { FAKE_AGY_DELAY_MS: '100', FAKE_AGY_MODE: 'R-probe' } });
  const launched = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '--background']);
  assert.equal(launched.status, 0, launched.stderr);
  const dir = onlyJob(runtime);
  const seen = await waitFor(() => readJson(join(dir, 'state.json'))?.conversationId, 10_000);
  assert.match(seen, CONVERSATION_ID);
  assert.equal(readJson(join(dir, 'result.json')), undefined, 'the result line has not been read yet');
  await waitFor(() => readJson(join(dir, 'result.json')), 20_000);
  const result = readJson(join(dir, 'result.json'));
  assert.equal(result.outcome.state, 'failed');
  assert.equal(result.outcome.failureClass, 'soft_denied');
  assert.equal(result.facts.resultStatus, 'success');
  assert.equal(result.facts.finishedReason, null);
  assert.equal(result.facts.denials.length, 6);
  assert.ok(result.facts.denials.every((denial) => denial.kind === 'deny_rule'));
  assert.equal(result.facts.decodeFailures, 0);
  assert.equal(result.facts.unknownEvents, 0);
  await waitFor(() => readJson(join(dir, 'state.json')).state === 'failed', 5000);
  assert.match(result.rendered, /^Outcome: failed {3}Class: soft_denied {3}Job: /m);
  assert.match(result.rendered, /Denial records: 6/);
});

test('a garbage line and a truncated stream decode without a crash, and the streamed review ends degraded with incomplete_run', (t) => {
  const runtime = makeRuntime(t, {
    fixture: '1.5.20/review-schema-sp07',
    extra: { FAKE_AGY_GARBAGE: '1', FAKE_AGY_TRUNCATE: '7' },
  });
  const run = reviewWait(runtime);
  assert.equal(run.status, 0, run.stderr);
  const dir = onlyJob(runtime);
  const result = readJson(join(dir, 'result.json'));
  assert.equal(result.outcome.state, 'degraded', 'the streamed text holds a valid review, so rule 8 ends degraded');
  assert.equal(result.outcome.failureClass, 'incomplete_run');
  assert.equal(result.reviewResult.source, 'response');
  assert.equal(result.facts.decodeFailures, 1);
  assert.equal(result.facts.resultStatus, null);
  const events = parseNdjson(readFileSync(join(dir, 'events.ndjson'), 'utf8'));
  assert.deepEqual(events.filter((entry) => entry.raw).map((entry) => entry.raw), ['not json']);
  assert.equal(readFileSync(join(dir, 'worker.log'), 'utf8'), '', 'the worker logged no crash');
});

test('a garbage line alone counts as a decode failure and leaves the review completed', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_GARBAGE: '1' } });
  assert.equal(reviewWait(runtime).status, 0);
  const result = readJson(join(onlyJob(runtime), 'result.json'));
  assert.equal(result.outcome.state, 'completed');
  assert.equal(result.facts.decodeFailures, 1);
});

test('a failed agy exit after the prompt ends the job with agent_error, partial with its streamed text', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/R-agy-error', extra: { FAKE_AGY_MODE: 'R-probe' } });
  assert.equal(reviewWait(runtime).status, 0);
  const result = readJson(join(onlyJob(runtime), 'result.json'));
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['partial', 'agent_error']);
  assert.equal(result.facts.exit.code, 3);
});

test('the SP-08T run, whose init names an agent, stops before the prompt with profile_unconfirmed', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/error-unknown-tools-sp08t' });
  assert.equal(reviewWait(runtime).status, 0);
  const result = readJson(join(onlyJob(runtime), 'result.json'));
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['failed', 'profile_unconfirmed']);
  assert.equal(result.facts.promptSent, false);
  assert.deepEqual(result.facts.confirmation.problems.map((entry) => entry.fact), ['init.agent']);
});

test('the companion refuses to launch inside a delegated run', (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { AGYCC_DELEGATED: '1' } });
  const run = reviewWait(runtime);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^delegated_run: /);
  assert.deepEqual(jobDirs(runtime.stateRoot), []);
});

test('the review command line through a killed waiting companion still reaches the terminal state', async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_DELAY_MS: '300' } });
  const child = startNode(COMPANION, ['review', '--state-root', runtime.stateRoot, '--session', '11111111-1111-4111-8111-111111111111', '--args', '--wait'], {
    cwd: runtime.repo,
    env: runtime.env,
    stdio: 'ignore',
  });
  const launched = await waitFor(() => jobDirs(runtime.stateRoot).some((dir) => readJson(join(dir, 'launch.json'))), 5000);
  assert.ok(launched, 'launch.json exists within 5 s');
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  const dir = onlyJob(runtime);
  const finished = await waitFor(() => readJson(join(dir, 'state.json'))?.state === 'completed', 20_000);
  assert.ok(finished, 'the worker completes the job after the companion is gone');
  await assertNoLeakedProcess(dir);
});
