// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the launch prune and the reaper accept a job folder only when it is a plain folder, so a link never leads them outside the state root. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pruneFolders } from '../plugins/agy/scripts/lib/review-context.mjs';
import { FAKE_AGY, makeTempDir } from './helpers.mjs';
import { COMPANION } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';

test('the launch prune skips a link in place of a job folder or of the jobs folder and keeps the folders of its target', { skip: !POSIX }, (t) => {
  const base = realpathSync(makeTempDir(t));
  const outside = join(base, 'user-project');
  mkdirSync(join(outside, 'context', 'notes'), { recursive: true });
  mkdirSync(join(outside, 'probe'));
  writeFileSync(join(outside, 'context', 'notes', 'design.md'), 'user notes\n');
  writeFileSync(join(outside, 'result.json'), '{"outcome":{"state":"completed"}}\n');
  const workspace = join(base, 'state', 'workspaces', 'repo-0123456789abcdef');
  const jobs = join(workspace, 'jobs');
  mkdirSync(join(jobs, 'review-mxdone00-000000', 'context'), { recursive: true });
  writeFileSync(join(jobs, 'review-mxdone00-000000', 'result.json'), '{}');
  symlinkSync(outside, join(jobs, 'review-mxaaaaaa-aaaaaa'));
  assert.equal(pruneFolders(workspace), 1, 'only the plain terminal job folder loses its folders');
  assert.equal(existsSync(join(jobs, 'review-mxdone00-000000', 'context')), false);
  assert.deepEqual(readdirSync(outside).sort(), ['context', 'probe', 'result.json']);
  assert.ok(existsSync(join(outside, 'context', 'notes', 'design.md')));
  const linked = join(base, 'state', 'workspaces', 'other-0123456789abcdef');
  const outsideJobs = join(base, 'user-jobs');
  mkdirSync(linked, { recursive: true });
  mkdirSync(join(outsideJobs, 'review-mxbbbbbb-bbbbbb', 'context'), { recursive: true });
  writeFileSync(join(outsideJobs, 'review-mxbbbbbb-bbbbbb', 'result.json'), '{}');
  symlinkSync(outsideJobs, join(linked, 'jobs'));
  assert.equal(pruneFolders(linked), 0);
  assert.ok(existsSync(join(outsideJobs, 'review-mxbbbbbb-bbbbbb', 'context')), 'a linked jobs folder is never pruned');
});

test('the reaper treats a link in place of a job folder as a gone folder: it drops the live entry and writes nothing through the link', { skip: !POSIX }, (t) => {
  const base = realpathSync(makeTempDir(t));
  const home = join(base, 'home');
  const root = join(base, 'data', 'agy-inline', 'state');
  mkdirSync(home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  writeFileSync(join(root, 'root.json'), JSON.stringify({ id: 'agycc-state-root', schemaVersion: 1 }));
  const deadPid = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
  const key = 'repo-0123456789abcdef';
  const jobId = 'gate-mxaaaaaa-aaaaaa';
  const outside = join(base, 'outside-folder');
  const tenMinutesAgo = new Date(Date.now() - 600_000).toISOString();
  mkdirSync(join(outside, 'context', 'notes'), { recursive: true });
  writeFileSync(join(outside, 'context', 'notes', 'user-file.txt'), 'user data\n');
  writeFileSync(join(outside, 'message.txt'), 'user message file\n');
  writeFileSync(join(outside, 'request.json'), JSON.stringify({ schemaVersion: 1, kind: 'gate', jobId, workspaceKey: key, createdAt: tenMinutesAgo }));
  writeFileSync(join(outside, 'launch.json'), JSON.stringify({ schemaVersion: 1, workerPid: deadPid, spawnedAt: tenMinutesAgo }));
  mkdirSync(join(root, 'workspaces', key, 'jobs'), { recursive: true });
  symlinkSync(outside, join(root, 'workspaces', key, 'jobs', jobId));
  mkdirSync(join(root, 'live'), { recursive: true });
  writeFileSync(join(root, 'live', `${jobId}.json`), JSON.stringify({ schemaVersion: 1, jobId, workspaceKey: key, kind: 'gate', createdAt: new Date().toISOString() }));
  const env = { PATH: process.env.PATH, HOME: home, AGYCC_AGY_PATH: FAKE_AGY };
  const run = spawnSync(process.execPath, [COMPANION, 'reap', '--state-root', root, '--workspace', key, '--job', jobId], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readdirSync(outside).sort(), ['context', 'launch.json', 'message.txt', 'request.json'], 'no reap record lands in the target and no sent-text name leaves it');
  assert.ok(existsSync(join(outside, 'context', 'notes', 'user-file.txt')));
  assert.equal(existsSync(join(root, 'live', `${jobId}.json`)), false, 'the live entry is dropped');
});
