// SPDX-License-Identifier: Apache-2.0
/** @file Checks the census and identity sources of the platform and the identity-checked signals. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { census, commandLine, identity, killTreeIfSame, signalGroupIfSame } from '../plugins/agy/scripts/lib/process.mjs';
import { alive, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SOURCE = { linux: 'proc', darwin: 'ps', win32: 'cim' };

const startChild = (t, marker, detached = true) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', marker], { stdio: 'ignore', detached });
  t.after(() => {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      // WHY: the test may have ended the child already.
    }
  });
  return child;
};

const identityOnceReadable = async (pid) => {
  for (let tries = 0; tries < 40; tries += 1) {
    const found = await identity(pid);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
};

test('IT3 check Process identity: the census of this platform finds a live child with its parent and keeps its start time across reads', async (t) => {
  const child = startChild(t, 'B-identity-child');
  const first = await identityOnceReadable(child.pid);
  assert.ok(first, 'the identity read finds the child');
  const taken = await census(process.platform);
  assert.equal(taken.error, null);
  assert.equal(taken.source, SOURCE[process.platform]);
  const listed = taken.entries.find((entry) => entry.identity.pid === child.pid);
  assert.ok(listed, 'the census lists the child');
  assert.equal(listed.parentPid, process.pid);
  assert.deepEqual(listed.identity, { pid: first.pid, startedAt: first.startedAt, command: first.command });
  if (POSIX) assert.equal(listed.pgid, child.pid, 'a detached child leads its own group');
  const second = await identity(child.pid);
  assert.equal(second.startedAt, first.startedAt);
  assert.ok(Math.abs(listed.startedAtMs - Date.now()) < 60_000 + listed.startPrecisionMs);
  assert.match(await commandLine(child.pid), /B-identity-child/);
  assert.equal(await identity(2 ** 22 + 12_345), null);
});

test('IT3 check Process identity: a recorded pid that now has another start time receives no signal', { skip: !POSIX }, async (t) => {
  const child = startChild(t, 'B-reused-pid');
  const live = await identityOnceReadable(child.pid);
  const recorded = { pid: live.pid, startedAt: 'Mon Jan  1 00:00:00 2024', command: live.command };
  assert.deepEqual(await signalGroupIfSame(recorded, 'SIGKILL'), { sent: false, pgid: null, reason: 'identity_changed' });
  assert.equal(alive(child.pid), true, 'the process with the reused pid lives');
  const matching = { pid: live.pid, startedAt: live.startedAt, command: live.command };
  const sent = await signalGroupIfSame(matching, 'SIGTERM');
  assert.deepEqual([sent.sent, sent.pgid], [true, child.pid]);
  assert.ok(await waitFor(() => !alive(child.pid), 3000), 'the matching group got the signal');
  assert.deepEqual(await signalGroupIfSame(matching, 'SIGTERM'), { sent: false, pgid: null, reason: 'gone' });
});

test('IT3 check Process identity: a checked group signal never reaches the caller own group', { skip: !POSIX }, async () => {
  const own = await identity(process.pid);
  const sibling = { pid: own.pid, startedAt: own.startedAt, command: own.command };
  const refused = await signalGroupIfSame(sibling, 'SIGCONT');
  assert.equal(refused.sent, false);
  assert.ok(['own_group', 'no_group'].includes(refused.reason), refused.reason);
  assert.deepEqual(await killTreeIfSame(sibling), { sent: false, reason: 'not_windows' });
});

test('IT3 check Windows CI: the CIM census finds a child, and the checked tree kill ends it', { skip: POSIX }, async (t) => {
  const child = startChild(t, 'B-windows-child', false);
  const live = await identityOnceReadable(child.pid);
  assert.ok(live, 'the CIM identity read finds the child');
  const taken = await census('win32');
  assert.ok(taken.entries.some((entry) => entry.identity.pid === child.pid && entry.parentPid === process.pid));
  assert.deepEqual(await killTreeIfSame({ pid: live.pid, startedAt: 'another start', command: live.command }), { sent: false, reason: 'identity_changed' });
  const killed = await killTreeIfSame({ pid: live.pid, startedAt: live.startedAt, command: live.command });
  assert.equal(killed.sent, true, killed.reason);
  assert.ok(await waitFor(() => !alive(child.pid), 5000));
});
