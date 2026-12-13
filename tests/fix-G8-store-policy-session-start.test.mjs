// SPDX-License-Identifier: Apache-2.0
/** @file Checks the order of the SessionStart duties: the start record comes first, and a failed later duty skips none of the others. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addLive } from '../plugins/agy/scripts/lib/state-live.mjs';
import { readStartRecords } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { PLUGIN_ROOT, runNode } from './helpers.mjs';
import { makeRuntime, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const SESSION_HOOK = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');
const KEY = 'repo-0123456789abcdef';

test('M6#3: a SessionStart whose launcher duty fails still writes its start record and scans the live index', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t);
  mkdirSync(runtime.data, { recursive: true });
  // WHY: a file in place of the launcher folder makes the launcher duty fail on every run, as the lost race of two entries does once.
  writeFileSync(join(runtime.data, 'launcher'), 'not a folder\n');
  assert.ok(openRoot(runtime.stateRoot, { create: true }).ok);
  const gone = 'review-gone-000001';
  addLive(runtime.stateRoot, { jobId: gone, workspaceKey: KEY, kind: 'review', createdAt: new Date().toISOString() });
  const hook = runNode(SESSION_HOOK, ['SessionStart'], {
    env: { ...runtime.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: runtime.data },
    input: JSON.stringify({ session_id: SESSION, cwd: runtime.repo, source: 'startup', transcript_path: '/t/one.jsonl' }),
    cwd: runtime.repo,
  });
  assert.equal(hook.status, 0, hook.stderr);
  const records = readStartRecords(runtime.stateRoot, SESSION);
  assert.equal(records.length, 1, `the start record exists: ${hook.stderr}`);
  assert.match(hook.stderr, /agy session hook: .*launcher/i, 'the failed duty stays visible on stderr');
  assert.ok(await waitFor(() => !existsSync(join(runtime.stateRoot, 'live', `${gone}.json`)), 15_000), 'the live-index scan still ran and its reaper removed the entry of the gone folder');
});
