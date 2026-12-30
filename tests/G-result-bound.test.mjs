// SPDX-License-Identifier: Apache-2.0
/** @file Checks that rescue and transfer results preserve the whole answer when workspace listings exceed the result record bound. */

import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { RESULT_RECORD_BYTES, openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { POSIX, SESSION, bRuntime, settleLeaks, terminalResult } from './B-hermetic.test.mjs';
import { assistantLine, commandLine, fakeConfigDir, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { FIXTURES, REPO_ROOT } from './helpers.mjs';
import { jobDirs, readJson, runCompanion } from './runtime-fixture.mjs';

const FLUSHING_AGY = join(REPO_ROOT, 'tests', 'fixtures', 'fix-G1-flushing-agy.mjs');
const RESCUE_FIXTURE = '1.5.20/D-t1-inside-write';
const TRANSFER_FIXTURE = '1.5.25/seed-sp11s';
const CHANGED_FILE = 'src/calc.js';

const scenarioOf = (fixture) => readJson(join(FIXTURES, `${fixture}.json`));

const fillWorkspace = (repo, count) => {
  // WHY: nested names grow each listing entry while keeping the paths within macOS limits.
  const segment = 'd'.repeat(240);
  const folder = join(repo, segment, segment, segment);
  mkdirSync(folder, { recursive: true });
  const prefix = 'f'.repeat(103);
  const names = Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(4, '0')}`);
  for (const name of names) {
    writeFileSync(join(folder, name), '');
  }
};

const companion = (runtime, command, args) => runCompanion(runtime, [command, '--state-root', runtime.stateRoot, '--session', SESSION, ...args]);

const startRescue = (runtime) => {
  const scratch = join(runtime.base, 'scratch');
  mkdirSync(scratch);
  openRoot(runtime.stateRoot, { create: true });
  createStartRecord(runtime.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: scratch, cwd: runtime.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  const argsFile = join(scratch, 'agy-args-rescue.txt');
  writeFileSync(argsFile, '--write fix it');
  const minted = companion(runtime, 'task-ticket', ['--args-file', argsFile, '--write', '--json']);
  assert.equal(minted.status, 0, minted.stderr || minted.stdout);
  const jobId = JSON.parse(minted.stdout).ticket.jobId;
  const launched = companion(runtime, 'task', ['--ticket', jobId, '--json']);
  assert.equal(launched.status, 0, launched.stderr || launched.stdout);
  return jobDirs(runtime.stateRoot).find((dir) => dir.endsWith(jobId));
};

const assertOversizedListing = (dir, copies) => {
  const bytes = statSync(join(dir, 'fingerprint.json')).size;
  assert.ok(copies * bytes > RESULT_RECORD_BYTES, `${copies} copies of fingerprint.json (${bytes} bytes each) must exceed the ${RESULT_RECORD_BYTES}-byte result bound`);
};

const assertSmallResult = (dir) => {
  const path = join(dir, 'result.json');
  assert.ok(!Object.hasOwn(readJson(path), 'truncated'), 'result.json has no truncated field');
  const bytes = statSync(path).size;
  assert.ok(bytes < 1024 * 1024, `result.json is ${bytes} bytes and must be smaller than 1 MiB`);
};

test('a rescue preserves the whole answer and reports other changes when workspace listings exceed the result bound', { skip: !POSIX }, async (t) => {
  const response = Array.from({ length: 1000 }, (_, index) => `Observation ${index}: The parser handles each input line independently.`).join('\n');
  const baseRuntime = bRuntime(t, { fixture: RESCUE_FIXTURE, mode: null });
  const scenarioPath = join(baseRuntime.base, 'rescue-scenario.json');
  const scenario = scenarioOf(RESCUE_FIXTURE);
  // WHY: a write rescue expects sandboxed init, and the flushing stand-in sends the entire answer through the pipe.
  const stream = scenario.stream.map((event) => {
    if (event.event === 'init') return { ...event, init: { ...event.init, permission_mode: 'proceed-in-sandbox' } };
    if (event.event === 'result') return { ...event, result: { ...event.result, response } };
    return event;
  });
  writeFileSync(scenarioPath, JSON.stringify({ ...scenario, stream }));
  const runtime = { ...baseRuntime, env: { ...baseRuntime.env, AGYCC_AGY_PATH: FLUSHING_AGY, FIX_G1_SCENARIO: scenarioPath, FIX_G1_APPEND_PATH: CHANGED_FILE } };
  fillWorkspace(runtime.repo, 2500);

  const dir = startRescue(runtime);
  await terminalResult(dir, 60_000);
  assertOversizedListing(dir, 4);
  const { stdout } = companion(runtime, 'result', ['--args', basename(dir)]);
  assert.ok(stdout.includes(response), 'result contains the whole rescue answer');
  assert.ok(stdout.includes(`\nOther changes during the job:\n- ${CHANGED_FILE}\n`), `result lists ${CHANGED_FILE} under other changes`);
  assertSmallResult(dir);
  assert.deepEqual(await settleLeaks(runtime), [], 'no rescue process remains');
});

test('a transfer preserves the whole answer in result and confirm output when workspace listings exceed the result bound', { skip: !POSIX }, async (t) => {
  const response = scenarioOf(TRANSFER_FIXTURE).stream.find((event) => event.event === 'result').result.response.trimEnd();
  const baseRuntime = bRuntime(t, { fixture: TRANSFER_FIXTURE, mode: null });
  const { stateRoot, projectsDir } = fakeConfigDir(baseRuntime.base);
  const runtime = { ...baseRuntime, stateRoot };
  const transcript = writeTranscript(projectsDir, runtime.repo, `${SESSION}.jsonl`, [userLine(1, 'Fix the parser.'), assistantLine(2, 'Fixed.'), commandLine(3, '/agy:transfer')]);
  fillWorkspace(runtime.repo, 5000);

  const preview = companion(runtime, 'transfer', ['--args', `--source ${transcript}`, '--json']);
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  const transferId = JSON.parse(preview.stdout).transfer.id;
  const confirmed = companion(runtime, 'transfer', ['--args', `--confirm ${transferId}`, '--wait']);
  assert.equal(confirmed.status, 0, confirmed.stderr || confirmed.stdout);
  const [dir] = jobDirs(runtime.stateRoot);
  await terminalResult(dir, 60_000);
  assertOversizedListing(dir, 2);
  const { stdout } = companion(runtime, 'result', ['--args', basename(dir)]);
  assert.ok(stdout.includes(response), 'result contains the whole transfer answer');
  assert.ok(confirmed.stdout.includes(response), 'transfer confirm contains the whole answer');
  assertSmallResult(dir);
});
