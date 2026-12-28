// SPDX-License-Identifier: Apache-2.0
/** @file Checks the census and identity sources of the platform and the identity-checked signals. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { census, identity, isStillRunning, readIdentity, signalGroupIfSame } from '../plugins/agy/scripts/lib/process.mjs';
import { alive, waitFor } from './helpers.mjs';

const startChild = (t, marker) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', marker], { stdio: 'ignore', detached: true });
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
  const taken = await census();
  assert.equal(taken.error, null);
  const listed = taken.entries.find((entry) => entry.identity.pid === child.pid);
  assert.ok(listed, 'the census lists the child');
  assert.equal(listed.parentPid, process.pid);
  assert.deepEqual(listed.identity, { pid: first.pid, startedAt: first.startedAt, command: first.command });
  assert.equal(listed.pgid, child.pid, 'a detached child leads its own group');
  const second = await identity(child.pid);
  assert.equal(second.startedAt, first.startedAt);
  assert.ok(Math.abs(listed.startedAtMs - Date.now()) < 60_000 + listed.startPrecisionMs);
  assert.equal(await identity(2 ** 22 + 12_345), null);
});

test('IT3 check Process identity: a recorded pid that now has another start time receives no signal', async (t) => {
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

test('IT3 check Process identity: a checked group signal never reaches the caller own group', async () => {
  const own = await identity(process.pid);
  const sibling = { pid: own.pid, startedAt: own.startedAt, command: own.command };
  const refused = await signalGroupIfSame(sibling, 'SIGCONT');
  assert.equal(refused.sent, false);
  assert.ok(['own_group', 'no_group'].includes(refused.reason), refused.reason);
});

const identityFields = (found) => ({ pid: found.pid, startedAt: found.startedAt, command: found.command });

test('IT3 check Process identity: a process that renames itself after start keeps one identity across reads and in the census', async (t) => {
  const child = spawn(process.execPath, ['-e', "setTimeout(() => { process.title = 'renamed-later'; }, 300); setTimeout(() => {}, 60000)"], { stdio: 'ignore', detached: true });
  t.after(() => {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      // WHY: the child may have ended already.
    }
  });
  const early = await identityOnceReadable(child.pid);
  assert.ok(early, 'the identity read finds the child before its rename');
  await new Promise((resolve) => setTimeout(resolve, 700));
  const later = await identity(child.pid);
  assert.deepEqual(identityFields(later), identityFields(early), 'the identity after the rename equals the identity before it');
  const listed = (await census()).entries.find((entry) => entry.identity.pid === child.pid);
  assert.deepEqual(listed?.identity, identityFields(early), 'the census names the renamed child with the same identity');
});

test('IT3 check Process identity: the census start time of a new child lies within the start precision of its spawn', async (t) => {
  const before = Date.now();
  const child = startChild(t, 'B-start-time');
  const after = Date.now();
  assert.ok(await identityOnceReadable(child.pid), 'the identity read finds the child');
  const listed = (await census()).entries.find((entry) => entry.identity.pid === child.pid);
  assert.ok(listed, 'the census lists the child');
  const low = before - listed.startPrecisionMs;
  const high = after + listed.startPrecisionMs;
  assert.ok(listed.startedAtMs >= low && listed.startedAtMs <= high, `startedAtMs is ${listed.startedAtMs - before} ms after the spawn began; the precision is ${listed.startPrecisionMs} ms`);
});

test('a recorded program is gone only when that is proven: by its number, or by another start under the same number', async (t) => {
  const child = startChild(t, 'B-still-running');
  assert.equal(await isStillRunning({ pid: child.pid, started: null }), true, 'nobody knew its start');
  // Where the list of programs can be read, another start is another program. Where it cannot, nothing is proven.
  const found = await identityOnceReadable(child.pid);
  assert.equal(await isStillRunning({ pid: child.pid, started: found?.startedAt ?? 'any' }), true);
  assert.equal(await isStillRunning({ pid: child.pid, started: 'another start' }), found === null);
  child.kill('SIGKILL');
  assert.ok(await waitFor(() => !alive(child.pid), 3000));
  for (const started of [null, 'any']) assert.equal(await isStillRunning({ pid: child.pid, started }), false);
});

test('IT3 check Process identity: on Linux a zombie whose parent never collects it reads gone and stays out of the census', { skip: process.platform !== 'linux' }, async (t) => {
  // WHY: the shell execs into a sleep that never waits for children, so its background child stays a zombie after it exits.
  const holder = spawn('/bin/sh', ['-c', 'sleep 0.1 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  t.after(() => {
    try {
      process.kill(-holder.pid, 'SIGKILL');
    } catch {
      // WHY: the group may have ended already.
    }
  });
  const zombie = Number(await new Promise((resolve) => holder.stdout.once('data', (chunk) => resolve(String(chunk).trim()))));
  const zombieState = () => {
    try {
      const text = readFileSync(`/proc/${zombie}/stat`, 'utf8');
      return text.charAt(text.lastIndexOf(')') + 2);
    } catch {
      return null;
    }
  };
  assert.ok(await waitFor(() => zombieState() === 'Z', 5000), 'the background child became a zombie');
  assert.deepEqual(await readIdentity(zombie), { status: 'gone' });
  const listed = (await census()).entries.find((entry) => entry.identity.pid === zombie);
  assert.equal(listed, undefined, 'the census leaves the zombie out');
});
