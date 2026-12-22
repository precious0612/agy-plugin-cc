// SPDX-License-Identifier: Apache-2.0
/** @file Checks the gate job kind: the prepare phase with its patches and bound, the prompt, the verdict of the result and the cleanup. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { toEvent, toFacts } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { GATE_PROMPT_ASSET, GATE_SCHEMA_ASSET, gateKind, verdictOf } from '../plugins/agy/scripts/lib/kind-gate.mjs';
import { FIXTURES, makeTempDir } from './helpers.mjs';

const POSIX = process.platform !== 'win32';
const MESSAGE = 'I changed src/a.js and ran the tests.';
const BRAND = /\bcodex\b|openai|\bgpt\b/i;

const gateWindow = (paths) => ({
  baseCommit: 'b'.repeat(40),
  head: 'c'.repeat(40),
  paths: paths.map(([path, status, flag = null]) => ({ path, status, digest: 'd', flag })),
  jobPaths: [{ path: 'job-written.txt', jobId: 'task-7' }],
  note: 'mark',
  hash: 'window-hash',
});

const makeJob = (t, paths, { message = MESSAGE, findings = ['Earlier: the loop bound.'] } = {}) => {
  const base = makeTempDir(t);
  const root = join(base, 'repo');
  const dir = join(base, 'job');
  mkdirSync(root);
  // WHY: a gate run takes drift records of its repository, and the gate runs only in a git repository.
  spawnSync('git', ['init', '-q', root]);
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', GATE_SCHEMA_ASSET), JSON.stringify(readSchema('stop-gate-output')));
  writeFileSync(join(dir, 'assets', GATE_PROMPT_ASSET), readPromptTemplate('stop-review-gate'));
  writeFileSync(join(dir, 'message.txt'), message);
  writeFileSync(join(dir, 'prompt.ndjson'), '{}\n');
  const request = {
    kind: 'gate',
    workspaceRoot: root,
    window: gateWindow(paths),
    windowHash: 'window-hash',
    findings,
    message: { size: Buffer.byteLength(MESSAGE), digest: createHash('sha256').update(MESSAGE).digest('hex') },
  };
  return { root, job: { id: 'gate-1', dir, request, stateRoot: base } };
};

const fakePatches = (calls) => async (root, range, path, sink, cap) => {
  calls.push({ root, range, path, cap });
  const text = `diff --git a/${path} b/${path}\n+changed ${path}\n`;
  sink.write(text);
  return { bytes: Buffer.byteLength(text), truncated: false, added: 1, removed: 0 };
};

test('IT6 Gate run: prepare takes the review profile, the probe, the init check and the 6 min turn limit in the repository root', async (t) => {
  const { root, job } = makeJob(t, [['src/a.js', 'M']]);
  const calls = [];
  const settings = await gateKind.prepare(job, { streamPatch: fakePatches(calls) });
  assert.equal(settings.permissionProfile, 'review-read-only');
  assert.equal(settings.cwd, root);
  assert.deepEqual(settings.addDirs, []);
  assert.equal(settings.printTimeout, '6m');
  assert.equal(settings.permissionsProbe, true);
  assert.deepEqual(settings.initCheck, { profile: 'review-read-only', cwd: root, schema: true });
  assert.equal(settings.promptRecord, 'digest');
  assert.deepEqual(settings.expectation.schema.required, ['decision', 'reason', 'paths']);
  assert.deepEqual(calls, [{ root, range: { from: 'b'.repeat(40), to: null, source: 'window' }, path: 'src/a.js', cap: 1024 * 1024 }]);
});

test('IT6 Gate input: the window and the masked message reach the prompt inside the data block, and no job-path content', async (t) => {
  const { job } = makeJob(t, [['src/a.js', 'M', { kind: 'changed_while_running', jobId: 'review-2' }]]);
  const calls = [];
  const settings = await gateKind.prepare(job, { streamPatch: fakePatches(calls) });
  const prompt = gateKind.buildPrompt(job.request, readFileSync(settings.templatePath, 'utf8'), settings.promptValues, 'denied');
  assert.ok(prompt.includes(readPromptTemplate('tool-rules-denied').trimEnd()));
  const sandboxed = gateKind.buildPrompt(job.request, readFileSync(settings.templatePath, 'utf8'), settings.promptValues, 'sandboxed');
  assert.ok(sandboxed.includes(readPromptTemplate('tool-rules-sandboxed').trimEnd()));
  const begin = prompt.indexOf('BEGIN UNTRUSTED REPOSITORY DATA ');
  const end = prompt.indexOf('END UNTRUSTED REPOSITORY DATA ');
  assert.ok(begin > 0 && end > begin);
  const block = prompt.slice(begin, end);
  for (const part of ['## Gate Window', '- M src/a.js (changed while job review-2 ran)', '- job-written.txt (job task-7)', '## Patches', '+changed src/a.js', '## Previous Claude Response', MESSAGE, '## Earlier Gate Findings', '- Earlier: the loop bound.']) {
    assert.ok(block.includes(part), part);
  }
  assert.ok(!prompt.slice(0, begin).includes(MESSAGE));
  assert.equal(calls.some((call) => call.path === 'job-written.txt'), false);
  assert.doesNotMatch(prompt, /SPDX|Adapted from|\{\{/);
  assert.doesNotMatch(prompt, BRAND);
  assert.match(prompt, /^<task>\nRun a stop-gate review of the edits in the gate window\./);
});

test('prepare switches to context files above the inline limits and inlines untracked text up to 24 KiB', async (t) => {
  const { root, job } = makeJob(t, [
    ['src/a.js', 'M'],
    ['src/b.js', 'M'],
    ['notes.txt', '??'],
    ['big.bin', '??'],
    ['link.txt', '??'],
  ]);
  writeFileSync(join(root, 'notes.txt'), 'untracked notes\n');
  writeFileSync(join(root, 'big.bin'), Buffer.from([0, 1, 2]));
  if (POSIX) symlinkSync('/etc/hosts', join(root, 'link.txt'));
  const calls = [];
  const settings = await gateKind.prepare(job, { streamPatch: fakePatches(calls) });
  assert.deepEqual(settings.addDirs, [join(job.dir, 'context')]);
  assert.deepEqual(calls.map((call) => call.path), ['src/a.js', 'src/b.js']);
  assert.deepEqual(readdirSync(join(job.dir, 'context')).sort(), ['patch-1.diff', 'patch-2.diff', 'patch-3.diff']);
  const block = settings.promptValues.DATA_BLOCK;
  const nonce = /^BEGIN UNTRUSTED REPOSITORY DATA ([0-9a-f]+)$/m.exec(block)[1];
  assert.equal(readFileSync(join(job.dir, 'context', 'patch-3.diff'), 'utf8'), `BEGIN UNTRUSTED REPOSITORY DATA ${nonce}\nnew untracked file\nuntracked notes\nEND UNTRUSTED REPOSITORY DATA ${nonce}\n`);
  assert.match(block, /## Patch Index\n- 1\. src\/a\.js: .*patch-1\.diff/);
  assert.match(block, /- 4\. big\.bin: not included \(binary\)/);
  if (POSIX) assert.match(block, /- 5\. link\.txt: not included \(link\)/);
  assert.match(settings.promptValues.INPUT_GUIDANCE, /Patch Index/);
});

test('IT6 Gate deadline: a prepare phase beyond the prepare bound ends with preparation_failed', async (t) => {
  const { job } = makeJob(t, [['src/a.js', 'M']]);
  const slow = () => new Promise(() => {});
  await assert.rejects(gateKind.prepare(job, { streamPatch: slow, prepareBoundMs: 50 }), (error) => error.failureClass === 'preparation_failed' && /bound/.test(error.message));
});

test('prepare refuses a message file that differs from its request', async (t) => {
  const { job } = makeJob(t, [['src/a.js', 'M']]);
  writeFileSync(join(job.dir, 'message.txt'), 'swapped');
  await assert.rejects(gateKind.prepare(job, { streamPatch: fakePatches([]) }), (error) => error.failureClass === 'preparation_failed');
});

const fixtureFacts = (name) => {
  const scenario = JSON.parse(readFileSync(join(FIXTURES, '1.5.25', `${name}.json`), 'utf8'));
  const schema = readSchema('stop-gate-output');
  const fill = (value) => {
    if (value === '${JSON_SCHEMA}') return schema;
    if (typeof value === 'string') return value.replaceAll('${CWD}', '/repo').replaceAll('${CONVERSATION_ID}', '00000000-0000-4000-8000-000000000001');
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
    return value;
  };
  const events = scenario.stream.map((line) => toEvent(JSON.stringify(fill(line))));
  return toFacts({ events, exit: { code: 0, signal: null }, decodeFailures: 0, stderrTail: '', agyVersion: '1.5.25', drain: null });
};

const resultOf = (name, state = 'completed') =>
  gateKind.buildResult({
    jobId: 'gate-1',
    request: { workspaceRoot: '/repo', window: gateWindow([['src/calc.js', 'M']]) },
    facts: fixtureFacts(name),
    outcome: { state, failureClass: null, schemaErrors: [] },
    nonce: 'n0nce',
  });

test('IT6 Gate run: a structured verdict, a JSON verdict in the response, a denial and prose give their verdicts', () => {
  const allow = resultOf('E-gate-allow');
  assert.deepEqual(allow.payload, { verdict: { decision: 'ALLOW', reason: 'The edits keep the loop bound and add no regression.', paths: [] }, verdictSource: 'structured_output', groundedPaths: [], drift: null });
  const block = resultOf('E-gate-block');
  assert.equal(block.payload.verdict.decision, 'BLOCK');
  assert.deepEqual(block.payload.groundedPaths, ['src/calc.js']);
  assert.deepEqual(resultOf('E-gate-block-outside').payload.groundedPaths, []);
  const fallback = resultOf('E-gate-response-json', 'degraded');
  assert.equal(fallback.payload.verdictSource, 'response');
  assert.deepEqual(fallback.payload.groundedPaths, ['src/calc.js']);
  assert.equal(resultOf('E-gate-prose', 'failed').payload.verdict, null);
  const denied = fixtureFacts('E-gate-denied');
  assert.equal(denied.denials.length, 1);
  assert.equal(resultOf('E-gate-denied', 'failed').payload.verdict, null);
  assert.match(block.rendered, /^# Review Gate\nOutcome: completed {3}Class: none {3}Job: gate-1 {3}Decision: unknown\n/);
});

test('the verdict needs the schema: extra fields, a wrong decision or a missing path list fail', () => {
  const schema = readSchema('stop-gate-output');
  const base = { exit: { code: 0 }, structuredOutput: null, response: null, denials: [] };
  assert.equal(verdictOf({ ...base, structuredOutput: { decision: 'MAYBE', reason: 'r', paths: [] } }, schema).verdict, null);
  assert.equal(verdictOf({ ...base, structuredOutput: { decision: 'ALLOW', reason: 'r' } }, schema).verdict, null);
  assert.equal(verdictOf({ ...base, structuredOutput: { decision: 'ALLOW', reason: 'r', paths: [], extra: 1 } }, schema).verdict, null);
  assert.equal(verdictOf({ ...base, response: '{"decision":"ALLOW","reason":"r","paths":[]}' }, schema).verdictSource, 'response');
  assert.equal(verdictOf(null, schema).verdict, null);
});

test('IT6 Gate input: after the terminal state the job folder holds no message.txt, no prompt and no context folder', async (t) => {
  const { job } = makeJob(t, [['a', 'M'], ['b', 'M'], ['c', 'M']]);
  await gateKind.prepare(job, { streamPatch: fakePatches([]) });
  assert.ok(existsSync(join(job.dir, 'context')));
  await gateKind.afterTerminal(job, { state: 'completed', failureClass: null, schemaErrors: [] });
  for (const name of ['message.txt', 'prompt.ndjson', 'context']) assert.equal(existsSync(join(job.dir, name)), false, name);
  await gateKind.afterTerminal(job, { state: 'completed', failureClass: null, schemaErrors: [] });
});
