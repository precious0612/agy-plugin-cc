// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the gate window flags paths by the drift records of review, gate, seed and running jobs, and that gate runs take drift records. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { readPromptTemplate, readSchema } from '../plugins/agy/scripts/lib/assets.mjs';
import { compare } from '../plugins/agy/scripts/lib/fingerprint.mjs';
import { runGatedStop } from '../plugins/agy/scripts/lib/gate-hook.mjs';
import { msToIso } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { markOf, takeMark } from '../plugins/agy/scripts/lib/gate-window.mjs';
import { driftRecord } from '../plugins/agy/scripts/lib/git.mjs';
import { GATE_PROMPT_ASSET, GATE_SCHEMA_ASSET, gateKind } from '../plugins/agy/scripts/lib/kind-gate.mjs';
import { driftSummary } from '../plugins/agy/scripts/lib/kind-review.mjs';
import { createMark, writeGate } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { SCHEMA_VERSION, ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { makeTempDir } from './helpers.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const ENABLED_AT = '2026-12-01T00:00:00.000Z';
const NOW_MS = Date.parse('2026-12-10T10:00:00.000Z');

const makeGate = async (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...args) => spawnSync('git', ['-c', 'user.email=gate@example.invalid', '-c', 'user.name=gate', ...args], { cwd: repo, env: { ...process.env, HOME: base }, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(repo, 'src', 'calc.js'), 'export const one = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const data = join(base, 'data', 'agy-inline');
  const stateRoot = join(data, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const workspace = workspaceKey(repo);
  ensureWorkspace(stateRoot, workspace);
  writeGate(stateRoot, workspace.key, { schemaVersion: SCHEMA_VERSION, enabledAt: ENABLED_AT, disclosureVersion: 'v1' });
  createMark(stateRoot, workspace.key, SESSION, markOf((await takeMark(repo, 30_000)).snapshot, ENABLED_AT, 'setup'));
  return { base, repo, data, stateRoot, workspace, edit: (name, text) => writeFileSync(join(repo, name), text) };
};

const jobDir = (gate, id) => {
  const dir = join(gate.stateRoot, 'workspaces', gate.workspace.key, 'jobs', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ schemaVersion: 1, jobId: id, kind: id.split('-')[0], sessionId: SESSION, workspaceKey: gate.workspace.key, createdAt: msToIso(NOW_MS - 120_000) }));
  return dir;
};

const finished = (gate, id, drift) => {
  const dir = jobDir(gate, id);
  const endedAt = msToIso(NOW_MS - 60_000);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: id, state: 'completed', failureClass: null, completedAt: endedAt }));
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ schemaVersion: 1, jobId: id, outcome: { state: 'completed', failureClass: null, schemaErrors: [] }, drift, completedAt: endedAt }));
};

/**
 * Runs one gated Stop with the default job reads and returns the window of the gate job that it launched.
 */
const stopWindow = async (gate) => {
  const launches = [];
  const deps = {
    env: { HOME: gate.base, TMPDIR: gate.base },
    cwd: gate.repo,
    now: () => NOW_MS,
    identity: async () => ({ pid: process.pid, startedAt: 'now', command: 'node' }),
    lease: async () => ({ status: 'taken', release: () => {} }),
    acceptedDisclosureVersions: () => ['v1'],
    redact: (text) => text,
    grants: () => [],
    launchGate: () => ({ ok: true, placement: { kind: 'hook' } }),
    activeJobs: () => [],
    firstRunNotice: () => null,
    predecessorOf: () => null,
    fixFor: () => null,
    launch: (request) => {
      launches.push(request.request);
      throw new Error('the test records the request only');
    },
  };
  await runGatedStop({ session_id: SESSION, cwd: gate.repo, stop_hook_active: false }, gate.data, () => 1000, deps);
  assert.equal(launches.length, 1);
  return launches[0].window;
};

const flags = (window) => Object.fromEntries(window.paths.map((entry) => [entry.path, entry.flag]));

test('M4-gate#7: a finished review and a finished seed flag the paths that their drift records name', async (t) => {
  const gate = await makeGate(t);
  gate.edit('src/calc.js', 'export const one = 2;\n');
  const reviewBefore = await driftRecord(gate.repo);
  gate.edit('review-hook.txt', 'written by a hook during the review\n');
  const reviewAfter = await driftRecord(gate.repo);
  finished(gate, 'review-mxaaaaaa-aaaaaa', driftSummary({ before: reviewBefore, after: reviewAfter, change: compare(reviewBefore.fingerprint, reviewAfter.fingerprint) }));
  const seedBefore = await driftRecord(gate.repo);
  gate.edit('seed-hook.txt', 'written by a hook during the seed\n');
  const seedAfter = await driftRecord(gate.repo);
  finished(gate, 'seed-mxbbbbbb-bbbbbb', [seedBefore, seedAfter]);
  assert.deepEqual(flags(await stopWindow(gate)), {
    'review-hook.txt': { kind: 'changed_while_running', jobId: 'review-mxaaaaaa-aaaaaa' },
    'seed-hook.txt': { kind: 'changed_while_running', jobId: 'seed-mxbbbbbb-bbbbbb' },
    'src/calc.js': null,
  });
});

test('M4-gate#7: a running job flags the window paths that differ from its first drift record', async (t) => {
  const gate = await makeGate(t);
  gate.edit('src/calc.js', 'export const one = 2;\n');
  gate.edit('src/kept.js', 'kept\n');
  const dir = jobDir(gate, 'review-mxcccccc-cccccc');
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ schemaVersion: 1, jobId: 'review-mxcccccc-cccccc', state: 'running', phase: 'review', worker: { pid: process.pid } }));
  writeFileSync(join(dir, 'fingerprint.json'), JSON.stringify(await driftRecord(gate.repo)));
  gate.edit('hook-written.txt', 'written by a hook while the review runs\n');
  gate.edit('src/kept.js', 'changed while the review runs\n');
  assert.deepEqual(flags(await stopWindow(gate)), {
    'hook-written.txt': { kind: 'changed_while_running', jobId: 'review-mxcccccc-cccccc' },
    'src/calc.js': null,
    'src/kept.js': { kind: 'changed_while_running', jobId: 'review-mxcccccc-cccccc' },
  });
});

test('M4-gate#7: a gate run takes a drift record in prepare and after the drain, and its result keeps the change', async (t) => {
  const gate = await makeGate(t);
  const dir = join(gate.base, 'job');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', GATE_SCHEMA_ASSET), JSON.stringify(readSchema('stop-gate-output')));
  writeFileSync(join(dir, 'assets', GATE_PROMPT_ASSET), readPromptTemplate('stop-review-gate'));
  const message = 'Done.';
  writeFileSync(join(dir, 'message.txt'), message);
  gate.edit('src/calc.js', 'export const one = 2;\n');
  const window = { baseCommit: (await takeMark(gate.repo, 30_000)).snapshot.head, head: 'h', paths: [{ path: 'src/calc.js', status: 'M', digest: 'd', flag: null }], jobPaths: [], note: 'mark', hash: 'w' };
  const request = { kind: 'gate', workspaceRoot: gate.repo, window, windowHash: 'w', findings: [], message: { size: Buffer.byteLength(message), digest: createHash('sha256').update(message).digest('hex') } };
  const job = { id: 'gate-mxdddddd-dddddd', dir, request, stateRoot: gate.stateRoot };
  const settings = await gateKind.prepare(job);
  assert.ok(existsSync(join(dir, 'fingerprint.json')), 'the first drift record sits in the job folder');
  assert.deepEqual(settings.jobFacts.drift.after, null);
  gate.edit('gate-hook.txt', 'written by a hook during the gate run\n');
  const verified = await gateKind.verify(job, { structuredOutput: null, responseText: null });
  assert.deepEqual(verified.drift.change.added, ['gate-hook.txt']);
  const built = gateKind.buildResult({ jobId: job.id, request, facts: null, outcome: { state: 'failed', failureClass: 'schema_invalid', schemaErrors: [] }, jobFacts: { ...settings.jobFacts, ...verified }, nonce: 'n' });
  assert.deepEqual(built.payload.drift.change.added, ['gate-hook.txt']);
  assert.equal(JSON.parse(readFileSync(join(dir, 'fingerprint.json'), 'utf8')).fingerprint.entries.some((entry) => entry.path === 'gate-hook.txt'), false);
  await gateKind.afterTerminal(job, { state: 'completed', failureClass: null, schemaErrors: [] });
  assert.equal(existsSync(join(dir, 'fingerprint.json')), false, 'a finished gate job keeps its drift only in the result');
});
