// SPDX-License-Identifier: Apache-2.0
/** @file Checks concurrent transfer seeds against the fake agy: one seed run per ledger key, and no wait behind a seed of another key. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { assistantLine, commandLine, fakeConfigDir, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { FAKE_AGY, PLUGIN_ROOT, makeTempDir, parseNdjson, runNode } from './helpers.mjs';
import { jobDirs, readJson, settleJobs } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER_SOURCE = '33333333-3333-4333-8333-333333333333';
const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'AGYCC_DELEGATED', 'BASH_DEFAULT_TIMEOUT_MS'];
// WHY: a slow `git status` widens the drift steps of each seed, the window in which a released lease used to let a second seed of the key run.
const STATUS_DELAY_S = '1.5';

const slowGitBin = (base) => {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = join(base, 'slow-git');
  mkdirSync(bin);
  const path = join(bin, 'git');
  writeFileSync(path, `#!/bin/sh\ncase " $* " in *" status "*) sleep ${STATUS_DELAY_S} ;; esac\nexec "${realGit}" "$@"\n`);
  chmodSync(path, 0o755);
  return bin;
};

const seedWorld = (t) => {
  const base = makeTempDir(t, 'agy-seed-');
  const config = fakeConfigDir(base);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const record = join(base, 'record');
  mkdirSync(repo);
  mkdirSync(home);
  spawnSync('git', ['init', '-q', repo]);
  const transcripts = [SESSION, OTHER_SOURCE].map((id, n) =>
    writeTranscript(config.projectsDir, repo, `${id}.jsonl`, [userLine(1, `Fix the parser ${n}.`), assistantLine(2, 'Fixed.'), commandLine(3, '/agy:transfer')]),
  );
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  const env = { ...inherited, HOME: home, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_FIXTURE: '1.5.25/seed-sp11s', FAKE_AGY_RECORD: record, PATH: `${slowGitBin(base)}:${inherited.PATH}` };
  return { stateRoot: config.stateRoot, repo, record, transcripts, env };
};

const companion = (world, args) => runNode(COMPANION, ['transfer', '--state-root', world.stateRoot, '--session', SESSION, ...args], { cwd: world.repo, env: world.env });

const preview = (world, transcript) => {
  const shown = companion(world, ['--args', `--source ${transcript}`]);
  assert.equal(shown.status, 0, shown.stderr);
  return shown.stdout.match(/^Transfer: ([0-9a-f]{32})/m)[1];
};

const confirmInBackground = (world, transferId) => {
  const confirmed = companion(world, ['--args', `--confirm ${transferId}`]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  return confirmed.stdout.match(/seed job (\S+) started/)[1];
};

const streamCalls = (world) => (existsSync(join(world.record, 'calls.ndjson')) ? parseNdjson(readFileSync(join(world.record, 'calls.ndjson'), 'utf8')).filter((call) => call.kind === 'stream') : []);

const resultOf = (world, jobId) => readJson(join(jobDirs(world.stateRoot).find((dir) => dir.endsWith(jobId)), 'result.json'));

test('two confirmed previews of one key at once seed one conversation; the later seed ends transfer_superseded before agy', { skip: !POSIX, timeout: 120_000 }, async (t) => {
  const world = seedWorld(t);
  const first = preview(world, world.transcripts[0]);
  const second = preview(world, world.transcripts[0]);
  const jobs = [confirmInBackground(world, first), confirmInBackground(world, second)];
  assert.ok(await settleJobs(world.stateRoot, 90_000), 'both seed workers ended');
  const results = jobs.map((jobId) => resultOf(world, jobId));
  const ends = results.map((result) => [result.outcome.state, result.outcome.failureClass]).toSorted();
  assert.deepEqual(ends, [['completed', null], ['failed', 'transfer_superseded']]);
  assert.equal(streamCalls(world).length, 1, 'agy received one seed run');
  assert.deepEqual(results.find((result) => result.outcome.state === 'completed').ledger, { number: 1, created: true });
});

test('a seed of another ledger key takes its own free transfer lease while a seed of the first key waits', { skip: !POSIX, timeout: 120_000 }, async (t) => {
  const world = seedWorld(t);
  const ids = [preview(world, world.transcripts[0]), preview(world, world.transcripts[0]), preview(world, world.transcripts[1])];
  const jobs = ids.map((transferId) => confirmInBackground(world, transferId));
  const otherDir = jobDirs(world.stateRoot).find((dir) => dir.endsWith(jobs[2]));
  const waits = [];
  const sampler = setInterval(() => waits.push(readJson(join(otherDir, 'state.json'))?.waitingFor ?? null), 25);
  t.after(() => clearInterval(sampler));
  assert.ok(await settleJobs(world.stateRoot, 90_000), 'every seed worker ended');
  clearInterval(sampler);
  assert.deepEqual(waits.filter((wait) => wait?.lease === 'transfer'), [], 'the seed of the other key never waited for a transfer lease');
  assert.equal(resultOf(world, jobs[2]).outcome.state, 'completed');
  const waitedForA = jobs.slice(0, 2).map((jobId) => readJson(join(jobDirs(world.stateRoot).find((dir) => dir.endsWith(jobId)), 'state.json')));
  assert.ok(waitedForA.every((state) => state.state === 'completed' || state.failureClass === 'transfer_superseded'));
});
