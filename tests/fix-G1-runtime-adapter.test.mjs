// SPDX-License-Identifier: Apache-2.0
/** @file Checks the print-mode adapter against a scripted agy: an init beyond the startup bound gets no prompt, and a failing event sink does not end the reading of agy's output. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { start } from '../plugins/agy/scripts/lib/backend-print.mjs';
import { bounds } from '../plugins/agy/scripts/lib/supervision.mjs';
import { makeTempDir } from './helpers.mjs';
import { waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const CONVERSATION = '00000000-0000-4000-8000-0000000000c1';

/**
 * Writes a scripted agy: it prints a version, writes a seed init after a delay, records any user event and ends at stdin's end or at a signal.
 *
 * @param {string} base - The test folder.
 * @param {{initDelayMs: number, stderrLines?: string[]}} script - The delay of the init event and the stderr lines after it.
 * @returns {{path: string, promptFile: string}} The script and the file that a received user event creates.
 */
const scriptedAgy = (base, { initDelayMs, stderrLines = [] }) => {
  const promptFile = join(base, 'prompt-received');
  const path = join(base, 'scripted-agy.mjs');
  writeFileSync(
    path,
    [
      "import { writeFileSync } from 'node:fs';",
      "if (process.argv.includes('--version')) { process.stdout.write('1.5.25\\n'); process.exit(0); }",
      "process.on('SIGINT', () => process.exit(130));",
      "process.stdin.on('data', () => writeFileSync(" + JSON.stringify(promptFile) + ", 'yes'));",
      "process.stdin.on('end', () => process.exit(0));",
      'setTimeout(() => {',
      `  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: '${CONVERSATION}', init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review' } }) + '\\n');`,
      `  for (const line of ${JSON.stringify(stderrLines)}) process.stderr.write(line + '\\n');`,
      `}, ${initDelayMs});`,
      'setInterval(() => {}, 1 << 30);',
    ].join('\n'),
  );
  return { path, promptFile };
};

const seedSpec = (dir, cwd, startupBoundMs) => {
  const limits = bounds('seed', 'transfer-seed', { platform: process.platform });
  return {
    jobId: 'seed-fix-000001',
    kind: 'seed',
    cwd,
    addDirs: [],
    turnText: 'hello',
    schemaPath: null,
    resume: null,
    permissionProfile: 'transfer-seed',
    customizationProfile: 'inherit',
    settingsPath: join(dir, 'profile.json'),
    model: null,
    effort: null,
    logPath: join(dir, 'agy.log'),
    printTimeout: limits.printTimeout,
    supervision: { ...limits, startup: { ...limits.startup, boundMs: startupBoundMs } },
    userLists: { allow: [], ask: [], deny: [] },
    initCheck: { profile: 'transfer-seed', cwd, permissionMode: 'request-review', agentAbsent: true, schemaAbsent: true },
  };
};

const withAgy = async (path, body) => {
  const saved = process.env.AGYCC_AGY_PATH;
  process.env.AGYCC_AGY_PATH = path;
  try {
    return await body();
  } finally {
    process.env.AGYCC_AGY_PATH = saved;
  }
};

const runOnce = async (t, { initDelayMs, startupBoundMs, stderrLines, onEvent = () => {} }) => {
  const base = makeTempDir(t);
  const dir = join(base, 'job');
  mkdirSync(dir);
  const agy = scriptedAgy(base, { initDelayMs, stderrLines });
  const handle = await withAgy(agy.path, () => start(seedSpec(dir, base, startupBoundMs), onEvent));
  return { handle, agy };
};

test('an init after the startup bound passes the init check but gets no prompt, and the stop ends the run before the prompt', { skip: !POSIX }, async (t) => {
  const { handle, agy } = await runOnce(t, { initDelayMs: 600, startupBoundMs: 200 });
  assert.ok(await waitFor(() => handle.activity().initAtMs !== null, 10_000), 'the init event arrived');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await handle.deliver({ target: 'leader', signal: 'SIGINT' });
  const facts = await handle.facts;
  assert.equal(facts.confirmation?.ok, true, 'the init itself passed the profile check');
  assert.equal(facts.promptSent, false);
  assert.equal(existsSync(agy.promptFile), false, 'agy received no user event');
  assert.deepEqual([facts.pluginStop?.phase, facts.pluginStop?.reason], ['before_prompt', 'startup_bound']);
});

test('an init within the startup bound gets the prompt', { skip: !POSIX }, async (t) => {
  const { handle, agy } = await runOnce(t, { initDelayMs: 50, startupBoundMs: 30_000 });
  const facts = await handle.facts;
  assert.equal(facts.promptSent, true);
  assert.equal(existsSync(agy.promptFile), true);
});

test('an event sink that throws on every line leaves the reading, the drain and the facts intact', { skip: !POSIX }, async (t) => {
  const failing = () => {
    throw new Error('the event record failed');
  };
  const { handle } = await runOnce(t, { initDelayMs: 50, startupBoundMs: 30_000, stderrLines: ['note one', 'note two'], onEvent: failing });
  const facts = await handle.facts;
  assert.equal(facts.conversationId, CONVERSATION, 'the init event still reached the facts');
  assert.equal(facts.promptSent, true);
  assert.ok(facts.drain.failures.some((failure) => failure.check === 'stdout_line' && failure.reason === 'the event record failed'));
  assert.ok(facts.drain.failures.some((failure) => failure.check === 'stderr_line'));
});
