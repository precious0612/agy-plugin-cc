// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the private state belongs to one plugin instance and that work in one project leaves the jobs of another alone. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JOB_FOLDER_SIZE_BOUND } from '../../plugins/agy/scripts/lib/retention.mjs';
import { prune } from '../../plugins/agy/scripts/lib/state-prune.mjs';
import { checkStateRootArgument } from '../../plugins/agy/scripts/lib/state.mjs';
import { makeTempDir } from '../helpers.mjs';
import { nameOf } from './requirements.mjs';

const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const HOUR = 3_600_000;

const finishedJob = (stateRoot, project, id, completedMs, folderBytes) => {
  const folder = join(stateRoot, 'workspaces', project, 'jobs', id);
  const completedAt = new Date(completedMs).toISOString();
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'request.json'), JSON.stringify({ kind: 'review', sessionId: null, createdAt: completedAt }));
  writeFileSync(join(folder, 'state.json'), JSON.stringify({ state: 'completed', phase: 'done', completedAt }));
  writeFileSync(join(folder, 'result.json'), JSON.stringify({ outcome: { state: 'completed' }, completedAt, folderBytes }));
  return folder;
};

test(nameOf('A8-01'), { todo: true }, () => {
  const pluginRoot = '/home/caller/.claude/plugins/cache/agy-plugins/agy/1.0.0';
  assert.equal(checkStateRootArgument('/home/caller/.claude/plugins/data/agy-agy-plugins/state', pluginRoot).ok, true, 'the folder of this instance');
  for (const foreign of ['/work/repo/agy-agy-plugins/state', '/work/repo/plugins/data/agy-agy-plugins/state', '/home/other/.claude/plugins/data/agy-agy-plugins/state']) {
    assert.equal(checkStateRootArgument(foreign, pluginRoot).ok, false, foreign);
  }
});

test(nameOf('A9-03'), { todo: true }, (t) => {
  const stateRoot = makeTempDir(t);
  const share = Math.ceil(JOB_FOLDER_SIZE_BOUND * 0.6);
  const foreign = finishedJob(stateRoot, 'project-b', `review-${(NOW - 3 * HOUR).toString(36)}-000001`, NOW - 3 * HOUR, share);
  finishedJob(stateRoot, 'project-a', `review-${(NOW - HOUR).toString(36)}-000002`, NOW - HOUR, share);
  prune(stateRoot, 'project-a', NOW, {
    listLive: () => ({ entries: [], invalid: [] }),
    listLeases: () => [],
    readGate: () => ({ status: 'absent', value: null, problem: null }),
    pruneSessionFiles: () => [],
  });
  assert.equal(existsSync(foreign), true, 'the job of project B is still there');
});
