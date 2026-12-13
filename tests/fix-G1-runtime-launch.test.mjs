// SPDX-License-Identifier: Apache-2.0
/** @file Checks that every launch runs the retention prune of its workspace and keeps the job it launched. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { launch } from '../plugins/agy/scripts/lib/launch.mjs';
import { ensureWorkspace, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { makeTempDir } from './helpers.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = Object.freeze({ key: 'repo-0000000000000001' });

const terminalJob = (jobsDir, id, kind, endedMs) => {
  const dir = join(jobsDir, id);
  const stamp = new Date(endedMs).toISOString();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ kind, sessionId: SESSION, createdAt: stamp }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ kind, state: 'completed', completedAt: stamp, updatedAt: stamp }));
  return dir;
};

const launchOnce = (t) => {
  const base = makeTempDir(t);
  const stateRoot = join(base, 'state');
  assert.equal(openRoot(stateRoot, { create: true }).ok, true);
  const workspace = { root: base, key: WORKSPACE.key };
  const jobsDir = join(ensureWorkspace(stateRoot, workspace), 'jobs');
  // WHY: the launch only needs a worker that starts; this one exits at once and leaves the job queued.
  const idle = join(base, 'idle-worker.mjs');
  writeFileSync(idle, '');
  return { stateRoot, workspace, jobsDir, start: () => launch({ stateRoot, workspace, request: { kind: 'review', sessionId: SESSION, createdAt: new Date().toISOString() }, assets: [], companionPath: idle }) };
};

test('a launch removes the terminal job folders past the age rows and keeps the recent ones and the launched job', (t) => {
  const context = launchOnce(t);
  const now = Date.now();
  const agedReview = terminalJob(context.jobsDir, 'review-aged-000001', 'review', now - 31 * DAY_MS);
  const agedGate = terminalJob(context.jobsDir, 'gate-aged-000001', 'gate', now - 8 * DAY_MS);
  const recentReview = terminalJob(context.jobsDir, 'review-recent-000001', 'review', now - 2 * DAY_MS);
  const recentGate = terminalJob(context.jobsDir, 'gate-recent-000001', 'gate', now - DAY_MS);
  const launched = context.start();
  assert.equal(existsSync(agedReview), false, 'a review folder older than 30 days goes');
  assert.equal(existsSync(agedGate), false, 'a gate folder older than 7 days goes');
  assert.ok(existsSync(recentReview) && existsSync(recentGate), 'recent folders stay');
  assert.ok(existsSync(join(launched.jobDir, 'request.json')), 'the launched job stays');
});

test('a launch keeps only the newest 20 terminal gate folders of its workspace', (t) => {
  const context = launchOnce(t);
  const now = Date.now();
  const gates = Array.from({ length: 22 }, (_, n) => terminalJob(context.jobsDir, `gate-count-${String(n).padStart(6, '0')}`, 'gate', now - (22 - n) * 60_000));
  context.start();
  assert.deepEqual(
    gates.map((dir) => existsSync(dir)),
    gates.map((_, n) => n >= 2),
    'the two oldest gate folders go',
  );
});
