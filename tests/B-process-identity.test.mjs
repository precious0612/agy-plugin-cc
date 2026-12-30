// SPDX-License-Identifier: Apache-2.0
/** @file Checks the census and identity sources of the platform and the identity-checked signals. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { census, commandLine, groupAlive, identity, killTreeIfSame, pidAlive, readIdentity, signalGroupIfSame } from '../plugins/agy/scripts/lib/process.mjs';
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

const identityFields = (found) => ({ pid: found.pid, startedAt: found.startedAt, command: found.command });

test('IT3 check Process identity: a process that renames itself after start keeps one identity across reads and in the census', { skip: !POSIX }, async (t) => {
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
  const listed = (await census(process.platform)).entries.find((entry) => entry.identity.pid === child.pid);
  assert.deepEqual(listed?.identity, identityFields(early), 'the census names the renamed child with the same identity');
});

test('IT3 check Process identity: the census start time of a new child lies within the start precision of its spawn', { skip: !POSIX }, async (t) => {
  const before = Date.now();
  const child = startChild(t, 'B-start-time');
  const after = Date.now();
  assert.ok(await identityOnceReadable(child.pid), 'the identity read finds the child');
  const listed = (await census(process.platform)).entries.find((entry) => entry.identity.pid === child.pid);
  assert.ok(listed, 'the census lists the child');
  const low = before - listed.startPrecisionMs;
  const high = after + listed.startPrecisionMs;
  assert.ok(listed.startedAtMs >= low && listed.startedAtMs <= high, `startedAtMs is ${listed.startedAtMs - before} ms after the spawn began; the precision is ${listed.startPrecisionMs} ms`);
});

test('pidAlive checks Linux process state and confirms a missing stat file', (t) => {
  const pid = 123;
  const path = `/proc/${pid}/stat`;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const statLine = (state, threads = 1) =>
    `${pid} (worker ) with spaces) ${state} 1 2 3 0 -1 0 0 0 0 0 0 0 0 0 20 0 ${threads} 0 12345`;
  const cases = [
    ...['R', 'S', 'D', 'T', 't'].map((state) => ({ name: `living state ${state}`, text: statLine(state), alive: true })),
    { name: 'Z with one thread', text: statLine('Z'), readsSelf: true, alive: false },
    { name: 'Z with zero threads', text: statLine('Z', 0), readsSelf: true, alive: false },
    { name: 'X with zero threads', text: statLine('X', 0), readsSelf: true, alive: false },
    { name: 'Z with two threads', text: statLine('Z', 2), alive: true },
    { name: 'Z without a thread count', text: statLine('Z').split(' ').slice(0, -3).join(' '), alive: true },
    { name: 'Z with an unreadable thread count', text: statLine('Z', '?'), alive: true },
    { name: 'Z with a different /proc/self PID', text: statLine('Z'), selfTarget: String(process.pid + 1), readsSelf: true, alive: true },
    { name: 'Z with an unreadable /proc/self', text: statLine('Z'), selfError: 'ENOENT', readsSelf: true, alive: true },
    { name: 'empty stat file', text: '', alive: true },
    { name: 'stat file without parentheses', text: statLine('Z').replace('(worker ) with spaces)', 'worker'), alive: true },
    { name: 'stat file without a state', text: `${pid} (worker)`, alive: true },
    ...['EACCES', 'EMFILE', 'EPERM'].map((code) => ({ name: `stat read reports ${code}`, readError: code, alive: true })),
    { name: 'ENOENT and a successful second signal', readError: 'ENOENT', signals: [null, null], alive: true },
    { name: 'ENOENT and EPERM on the second signal', readError: 'ENOENT', signals: [null, 'EPERM'], alive: true },
    { name: 'ENOENT and EINVAL on the second signal', readError: 'ENOENT', signals: [null, 'EINVAL'], alive: true },
    { name: 'ENOENT and ESRCH on the second signal', readError: 'ENOENT', signals: [null, 'ESRCH'], alive: false },
    { name: 'ESRCH on the stat read and second signal', readError: 'ESRCH', signals: [null, 'ESRCH'], alive: false },
    { name: 'EACCES on the first signal', signals: ['EACCES'], readsStat: false, alive: true },
    { name: 'EPERM on the first signal', signals: ['EPERM'], readsStat: false, alive: true },
    { name: 'ESRCH on the first signal', signals: ['ESRCH'], readsStat: false, alive: false },
    { name: 'successful signal on macOS', platform: 'darwin', readsStat: false, alive: true },
  ];

  let signalErrors;
  let statText;
  let statError;
  let selfTarget;
  let selfError;
  const kill = t.mock.method(process, 'kill', () => {
    const code = signalErrors.shift();
    if (code) throw Object.assign(new Error(code), { code });
    return true;
  });
  const read = t.mock.method(fs, 'readFileSync', () => {
    if (statError) throw Object.assign(new Error(statError), { code: statError });
    return statText;
  });
  const readSelf = t.mock.method(fs, 'readlinkSync', () => {
    if (selfError) throw Object.assign(new Error(selfError), { code: selfError });
    return selfTarget;
  });
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    kill.mock.restore();
    read.mock.restore();
    readSelf.mock.restore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();

  for (const scenario of cases) {
    const { name, signals = [null], readsStat = true, readsSelf = false } = scenario;
    Object.defineProperty(process, 'platform', { value: scenario.platform ?? 'linux' });
    signalErrors = [...signals];
    statText = scenario.text;
    statError = scenario.readError;
    selfTarget = scenario.selfTarget ?? String(process.pid);
    selfError = scenario.selfError;
    kill.mock.resetCalls();
    read.mock.resetCalls();
    readSelf.mock.resetCalls();

    assert.equal(pidAlive(pid), scenario.alive, name);
    assert.deepEqual(kill.mock.calls.map((call) => call.arguments), signals.map(() => [pid, 0]), `${name}: signal calls`);
    assert.deepEqual(read.mock.calls.map((call) => call.arguments), readsStat ? [[path, 'utf8']] : [], `${name}: stat reads`);
    assert.deepEqual(readSelf.mock.calls.map((call) => call.arguments), readsSelf ? [['/proc/self']] : [], `${name}: /proc/self reads`);
  }
});

test('groupAlive counts a group as gone only on ESRCH', (t) => {
  const pgid = 123;
  for (const [code, expected] of [['EACCES', true], ['EPERM', true], ['ESRCH', false]]) {
    const kill = t.mock.method(process, 'kill', () => {
      throw Object.assign(new Error(code), { code });
    });
    try {
      assert.equal(groupAlive(pgid), expected, code);
      assert.deepEqual(kill.mock.calls.map((call) => call.arguments), [[POSIX ? -pgid : pgid, 0]], `${code}: signal call`);
    } finally {
      kill.mock.restore();
    }
  }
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
  assert.doesNotThrow(() => process.kill(zombie, 0), 'the zombie still answers signal 0');
  assert.equal(pidAlive(zombie), false, 'the quick check counts the zombie as ended');
  assert.equal(pidAlive(process.pid), true, 'the quick check counts this process as alive');
  assert.equal(alive(zombie), false, 'the runtime helper counts the zombie as ended');
  assert.deepEqual(await readIdentity(zombie), { status: 'gone' });
  const listed = (await census('linux')).entries.find((entry) => entry.identity.pid === zombie);
  assert.equal(listed, undefined, 'the census leaves the zombie out');
});
