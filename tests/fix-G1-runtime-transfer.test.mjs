// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a discard after a confirm reports the sent handoff and keeps the pending record that answers a later confirm. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createExclusive, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { pendingPaths } from '../plugins/agy/scripts/lib/state-transfers.mjs';
import { confirm, discard, preview } from '../plugins/agy/scripts/lib/transfer.mjs';
import { assistantLine, commandLine, fakeConfigDir, READER, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { makeTempDir } from './helpers.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-12-09T10:00:00.000Z');
const KEY = 'repo-0000000000000000';

const startRecords = (stateRoot, sessionId) => {
  const dir = join(stateRoot, 'sessions', sessionId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^start-\d+\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')));
};

const world = (t) => {
  const base = makeTempDir(t);
  const config = fakeConfigDir(base);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  assert.ok(openRoot(config.stateRoot, { create: true }).ok);
  writeTranscript(config.projectsDir, repo, `${SESSION}.jsonl`, [userLine(1, 'Please build the parser.'), assistantLine(2, 'Done.'), commandLine(3, '/agy:transfer')]);
  const launches = [];
  // WHY: the launch port moves the pending handoff file into a job folder, as the launcher does before its spawn.
  const launch = ({ stateRoot, workspace, request, moves = [] }) => {
    const jobId = `seed-test-${launches.length + 1}`;
    const jobDir = join(stateRoot, 'workspaces', workspace.key, 'jobs', jobId);
    mkdirSync(jobDir, { recursive: true });
    createExclusive(join(jobDir, 'request.json'), { ...request, jobId });
    moves.forEach((move) => renameSync(move.from, join(jobDir, move.name)));
    launches.push(jobId);
    return { jobId, jobDir, workerPid: null };
  };
  const call = () => ({
    stateRoot: config.stateRoot,
    sessionId: SESSION,
    workspace: { root: repo, key: KEY },
    cwd: repo,
    env: { HOME: base },
    nowMs: NOW,
    ports: { readStartRecords: startRecords, readChecked: READER.readChecked, launch, prune: () => ({ removed: [], skipped: [] }) },
  });
  return { call, launches, stateRoot: config.stateRoot };
};

test('a discard after the confirm ends with transfer_used, says the handoff left, and keeps the pending record', async (t) => {
  const context = world(t);
  const shown = await preview(context.call(), { source: null, fresh: false });
  assert.equal(shown.form, 'preview');
  const transferId = shown.record.transferId;
  assert.equal((await confirm(context.call(), transferId)).form, 'launched');
  const discarded = discard(context.call(), transferId);
  assert.equal(discarded.form, 'error');
  assert.equal(discarded.error.type, 'transfer_used');
  assert.match(discarded.error.message, /confirmed/);
  assert.doesNotMatch(discarded.error.message, /nothing was sent/i);
  assert.ok(existsSync(pendingPaths(context.stateRoot, KEY, transferId).record), 'the pending record stays until its expiry');
  const again = await confirm(context.call(), transferId);
  assert.equal(again.error?.type, 'transfer_used', 'a later confirm still meets the consent check');
  assert.equal(context.launches.length, 1);
});

test('a discard before any confirm removes both pending files', async (t) => {
  const context = world(t);
  const shown = await preview(context.call(), { source: null, fresh: false });
  const paths = pendingPaths(context.stateRoot, KEY, shown.record.transferId);
  const discarded = discard(context.call(), shown.record.transferId);
  assert.equal(discarded.form, 'discarded');
  assert.deepEqual([existsSync(paths.record), existsSync(paths.handoff)], [false, false]);
});
