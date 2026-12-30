// SPDX-License-Identifier: Apache-2.0
/** @file Checks how SessionStart handles errors in its start record and live-index scan. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readNewestMark, writeGate } from '../plugins/agy/scripts/lib/state-gate.mjs';
import { readStartRecords } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot, SCHEMA_VERSION } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { PLUGIN_ROOT, makeTempDir, runNode } from './helpers.mjs';

const CAN_DENY = process.platform !== 'win32' && process.getuid() !== 0;
const SESSION = '11111111-1111-4111-8111-111111111111';
const SESSION_HOOK = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');

const hookFixture = (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', repo], { env: process.env });
  writeFileSync(join(repo, 'notes.txt'), 'one change\n');
  const data = join(base, 'agy-inline');
  const stateRoot = join(data, 'state');
  assert.ok(openRoot(stateRoot, { create: true }).ok);
  const { key } = workspaceKey(repo);
  writeGate(stateRoot, key, { schemaVersion: SCHEMA_VERSION, enabledAt: new Date().toISOString(), disclosureVersion: '0123456789abcdef' });
  const live = join(stateRoot, 'live');
  const runHook = () => {
    mkdirSync(live, { mode: 0o000 });
    try {
      return runNode(SESSION_HOOK, ['SessionStart'], {
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: data, AGYCC_DELEGATED: '' },
        input: JSON.stringify({ session_id: SESSION, cwd: repo, source: 'startup', transcript_path: '/t/one.jsonl' }),
        cwd: repo,
      });
    } finally {
      chmodSync(live, 0o700);
    }
  };
  return { stateRoot, key, runHook };
};

test('SessionStart records the start and takes its first turn mark when listing the live index fails', { skip: !CAN_DENY }, (t) => {
  const { stateRoot, key, runHook } = hookFixture(t);
  const hook = runHook();
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(readStartRecords(stateRoot, SESSION).length, 1);
  assert.match(hook.stderr, /agy session hook: live-index scan:.*EACCES/);
  assert.equal(readNewestMark(stateRoot, key, SESSION)?.mark.writer, 'SessionStart');
});

test('a start record error ends SessionStart before the live-index scan or first turn mark', { skip: !CAN_DENY }, (t) => {
  const { stateRoot, key, runHook } = hookFixture(t);
  writeFileSync(join(stateRoot, 'sessions'), 'blocks the start record directory');
  const hook = runHook();
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stdout, '');
  assert.match(hook.stderr, /^agy session hook: ENOTDIR:.*sessions\//);
  assert.doesNotMatch(hook.stderr, /live-index scan/);
  assert.equal(readNewestMark(stateRoot, key, SESSION), null);
});
