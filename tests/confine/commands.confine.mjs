// SPDX-License-Identifier: Apache-2.0
/** @file Runs commands through the command executor under the real confinement of this host. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { SECRET, commandsOf, describeTree, stage } from './stage.mjs';

const PROOF = process.platform === 'linux' ? 'stopped' : 'unproven';
const beatsIn = (folder) => (existsSync(join(folder, 'beats')) ? readFileSync(join(folder, 'beats'), 'utf8').length : 0);
// WHY: on a host without a confinement the command never starts, and the test must then fail instead of waiting for ever.
const reaches = async (count, holds) => {
  for (let tries = 0; tries < 250 && count() < holds; tries += 1) await pause(20);
  return count() >= holds;
};

test('Executor: a confined command works in its copy, reads its tools and reports its end', async (t) => {
  const place = stage(t);
  const { run } = commandsOf(place);
  const report = await run('cat input.txt > made.txt; echo "$HOME" > "$TMPDIR/note"; echo out; echo err >&2; exit 3');
  const { durationMs, provider, limits, ...rest } = report;
  assert.deepEqual(rest, { started: true, ended: 'exit', exitCode: 3, signal: null, stdout: { text: 'out\n', cut: false }, stderr: { text: 'err\n', cut: false }, writers: PROOF });
  assert.ok(durationMs > 0 && provider && Array.isArray(limits));
  assert.equal(readFileSync(join(place.work, 'made.txt'), 'utf8'), 'approved input\n');
  assert.equal(readFileSync(join(place.scratch, 'note'), 'utf8'), `${place.scratch}\n`);
  const node = await run('', { command: process.execPath, args: ['-e', 'require("node:fs").writeFileSync("node.txt", process.version); console.log("node works")'] });
  assert.deepEqual([node.stdout.text, node.exitCode], ['node works\n', 0], node.stderr.text);
});

test('Executor: a confined command changes neither its tools nor the control records', async (t) => {
  const place = stage(t);
  const tools = join(place.root, 'tools');
  mkdirSync(tools);
  writeFileSync(join(tools, 'tool.sh'), '#!/bin/sh\necho tool\n', { mode: 0o755 });
  const before = [tools, place.state, place.other, place.home].map(describeTree);
  const { run } = commandsOf(place, { toolchain: [tools], searchPath: [tools] });
  const script = 'tool.sh; for path in "$1/tool.sh" "$1/new" "$2/tasks/t1/approval.json" "$3/result.txt"; do echo x > "$path"; rm -f "$path"; done; echo tried';
  const report = await run('', { args: ['-c', script, 'sh', tools, place.state, place.other] });
  assert.equal(report.stdout.text, 'tool\ntried\n', report.stderr.text);
  assert.deepEqual([tools, place.state, place.other, place.home].map(describeTree), before);
});

test('Executor: a daemon in its own session stays confined, and Linux proves its end', async (t) => {
  const place = stage(t);
  const { run } = commandsOf(place);
  const daemon = 'use POSIX; exit if fork; setsid(); close STDOUT; close STDERR; for (1 .. 40) { open(F, ">>", "beats"); print F "x"; close F; open(G, ">", $ARGV[0]); print G "x"; close G; select(undef, undef, undef, 0.1); }';
  const target = join(place.state, 'escaped');
  const report = await run('', { args: ['-c', 'perl -e "$1" "$2"; while [ ! -s beats ]; do sleep 0.05; done; echo done', 'sh', daemon, target] });
  assert.deepEqual([report.ended, report.stdout.text, report.writers], ['exit', 'done\n', PROOF], report.stderr.text);
  const beats = beatsIn(place.work);
  await pause(1000);
  if (PROOF === 'stopped') assert.equal(beatsIn(place.work), beats, 'no process of the command is left');
  assert.equal(existsSync(target), false, 'the daemon reaches no control record');
  // WHY: macOS gives no proof, so this test waits until the daemon has ended by itself.
  if (PROOF === 'unproven') await pause(4000);
});

test('Executor: a time limit and a cancel end a confined command', async (t) => {
  const place = stage(t);
  const { run } = commandsOf(place);
  const line = 'echo x >> beats; while :; do echo x >> beats; sleep 0.1; done';
  const limited = await run(line, { timeoutMs: 800 });
  assert.deepEqual([limited.ended, limited.writers], ['timeout', PROOF], limited.reason);
  const stop = new AbortController();
  const running = run(line, {}, { signal: stop.signal });
  assert.ok(await reaches(() => beatsIn(place.work), beatsIn(place.work) + 6), 'the second command runs');
  stop.abort();
  const cancelled = await running;
  assert.deepEqual([cancelled.ended, cancelled.writers], ['cancel', PROOF], cancelled.reason);
  const beats = beatsIn(place.work);
  await pause(500);
  assert.equal(beatsIn(place.work), beats);
});

test('Executor: a program outside the tools does not run, also through a link in the copy', async (t) => {
  const place = stage(t);
  const { run } = commandsOf(place);
  writeFileSync(join(place.home, 'tool'), `#!/bin/sh\necho ${SECRET}\n`, { mode: 0o755 });
  for (const command of [join(place.home, 'tool'), join(place.work, 'link')]) {
    if (command.endsWith('link')) assert.equal((await run('ln -s "$0" link', { args: ['-c', 'ln -s "$1" link', 'sh', join(place.home, 'tool')] })).exitCode, 0);
    const report = await run('', { command, args: [] });
    assert.ok(!report.started || report.exitCode !== 0 || report.signal, command);
    assert.ok(!JSON.stringify(report).includes(SECRET));
  }
});
