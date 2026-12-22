// SPDX-License-Identifier: Apache-2.0
/** @file Checks whole transfer seeds against the fake agy: the X rows end to end, the consented bytes, the seed profile, the transfer lease, the removal of sent text, the reaper copies and the setup gate disclosure. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { encodeTurn } from '../plugins/agy/scripts/lib/agy-events.mjs';
import { version } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { createStartRecord } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { confirm as confirmTransfer, preview as previewTransfer } from '../plugins/agy/scripts/lib/transfer.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { assistantLine, commandLine, fakeConfigDir, userLine, writeTranscript } from './fixtures/state/F-fixtures.mjs';
import { FAKE_AGY, PLUGIN_ROOT, makeTempDir, parseNdjson, runNode, startNode } from './helpers.mjs';
import { alive, jobDirs, readJson, settleJobs, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');
const SESSION = '11111111-1111-4111-8111-111111111111';
const MARKER = 'quartz-lantern-meadow';
const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'AGYCC_DELEGATED', 'BASH_DEFAULT_TIMEOUT_MS'];
// WHY: the transfer-seed overlay denies these seven actions on every seed, before the user's own deny rules.
const SEED_DENY = ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)'];
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Creates a git repository with a transcript of one session, a configuration folder whose data folder holds the state root, a HOME and the fake agy.
 *
 * @param {import('node:test').TestContext} t - The test context.
 * @param {{fixture?: string, extra?: Record<string, string>, userSettings?: string | null}} [options] - The seed fixture, further environment variables and the text of the user's agy CLI settings file.
 * @returns {object} The world of the test.
 */
const seedWorld = (t, { fixture = '1.5.25/seed-sp11s', extra = {}, userSettings = null } = {}) => {
  const base = makeTempDir(t, 'agy-seed-');
  const config = fakeConfigDir(base);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const record = join(base, 'record');
  mkdirSync(repo);
  mkdirSync(home);
  spawnSync('git', ['init', '-q', repo]);
  if (userSettings !== null) {
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), userSettings);
  }
  const transcript = writeTranscript(config.projectsDir, repo, `${SESSION}.jsonl`, [userLine(1, `Fix the parser. ${MARKER}`), assistantLine(2, 'Fixed.'), commandLine(3, '/agy:transfer')]);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  const env = { ...inherited, HOME: home, AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_FIXTURE: fixture, FAKE_AGY_RECORD: record, ...extra };
  return { base, config, stateRoot: config.stateRoot, repo, home, record, transcript, env };
};

const companion = (world, subcommand, args) => runNode(COMPANION, [subcommand, '--state-root', world.stateRoot, '--session', SESSION, ...args], { cwd: world.repo, env: world.env });

const callsOf = (world) => (existsSync(join(world.record, 'calls.ndjson')) ? parseNdjson(readFileSync(join(world.record, 'calls.ndjson'), 'utf8')) : []);

/**
 * Runs the preview of the world's transcript and returns the transfer id with the pending handoff text.
 *
 * @param {object} world - The test world.
 * @returns {{transferId: string, handoff: string}} The transfer id and the bytes that agy will receive.
 */
const preview = (world) => {
  const shown = companion(world, 'transfer', ['--args', `--source ${world.transcript}`]);
  assert.equal(shown.status, 0, shown.stderr || shown.stdout);
  const handoffPath = shown.stdout.match(/^Full handoff, exactly as agy receives it: (.+)$/m)[1];
  return { transferId: shown.stdout.match(/^Transfer: ([0-9a-f]{32})/m)[1], handoff: readFileSync(handoffPath, 'utf8') };
};

/**
 * Previews and confirms one transfer with `--wait`, then waits until the seed worker ended.
 *
 * @param {object} world - The test world.
 * @returns {Promise<{handoff: string, output: string, dir: string, result: object}>} The consented handoff, the confirm output, the job folder and its result.
 */
const seed = async (world) => {
  const { transferId, handoff } = preview(world);
  const confirmed = companion(world, 'transfer', ['--args', `--confirm ${transferId}`, '--wait']);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.ok(await settleJobs(world.stateRoot), 'the seed worker ended');
  const [dir] = jobDirs(world.stateRoot);
  return { handoff, output: confirmed.stdout, dir, result: readJson(join(dir, 'result.json')) };
};

const assertNoLeak = async (dir) => {
  const pids = [readJson(join(dir, 'launch.json'))?.workerPid, readJson(join(dir, 'state.json'))?.agy?.pid].filter(Number.isInteger);
  assert.ok(await waitFor(() => pids.every((pid) => !alive(pid)), 5000), `no worker or agy process survives: ${pids}`);
};

const ledgerFiles = (world) => {
  const key = readdirSync(join(world.stateRoot, 'workspaces'))[0];
  const ledger = join(world.stateRoot, 'workspaces', key, 'transfers', 'ledger');
  return existsSync(ledger) ? readdirSync(ledger).flatMap((folder) => readdirSync(join(ledger, folder))) : [];
};

const ROWS = [
  ['X1', '1.5.25/seed-sp11s', 'completed', null],
  ['X2', '1.5.25/F-x2-tool-step', 'failed', 'seed_tool_action'],
  ['X3', '1.5.25/F-x3-denied-step', 'degraded', 'soft_denied'],
  ['X4', '1.5.25/F-x4-subagent', 'failed', 'fanout_unverified'],
  ['X5', '1.5.25/F-x5-empty-response', 'failed', 'empty_response'],
  ['X6', '1.5.25/F-x6-waiting', 'failed', 'incomplete_run'],
];

for (const [id, fixture, state, failureClass] of ROWS) {
  test(`${id} end to end: the seed passes the probe and the init check, runs once and ends ${state}${failureClass ? ` with ${failureClass}` : ''}`, { skip: !POSIX }, async (t) => {
    const world = seedWorld(t, { fixture });
    const { output, dir, result } = await seed(world);
    assert.deepEqual([result.outcome.state, result.outcome.failureClass], [state, failureClass]);
    assert.equal(result.facts.confirmation.ok, true, 'the init check passed');
    const kinds = callsOf(world).map((call) => call.kind);
    assert.equal(kinds.filter((kind) => kind === 'permissions').length, 1, 'one permissions probe');
    assert.equal(kinds.filter((kind) => kind === 'stream').length, 1, 'one seed run');
    const usable = state === 'completed' || state === 'degraded';
    assert.equal(ledgerFiles(world).length, usable ? 1 : 0, 'only a usable seed creates its ledger record');
    assert.equal(/^Resume \(POSIX\): cd '/m.test(output), usable, 'a usable seed prints the resume lines');
    assert.equal(/agy conversations clean [0-9a-f-]+ --yes/.test(output), state === 'failed', 'a failed seed prints the clean command as text');
    assert.ok(!callsOf(world).some((call) => call.kind === 'conversations'), 'the plugin never runs the clean command of a seed');
    await assertNoLeak(dir);
  });
}

test('X7: a probe whose global deny list lacks read_file(*) or a user deny rule fails with profile_unconfirmed, and no seed run starts', { skip: !POSIX }, async (t) => {
  for (const dropped of ['read_file(*)', 'read_file(secret.txt)']) {
    const world = seedWorld(t, { extra: { FAKE_AGY_MODE: 'F-probe-gap', FAKE_AGY_DROP_RULE: dropped }, userSettings: JSON.stringify({ permissions: { deny: ['read_file(secret.txt)'] } }) });
    const { result, dir } = await seed(world);
    assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['failed', 'profile_unconfirmed'], dropped);
    assert.ok(callsOf(world).some((call) => call.kind === 'permissions'), dropped);
    assert.ok(!callsOf(world).some((call) => call.kind === 'stream'), `${dropped}: no seed run`);
    assert.equal(ledgerFiles(world).length, 0);
    await assertNoLeak(dir);
  }
});

test('X8: an unparsable user CLI settings file fails with inherited_config_conflict before any agy process', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t, { userSettings: '{ "permissions": ' });
  const { result } = await seed(world);
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.outcome.part.id], ['failed', 'inherited_config_conflict', 'K3']);
  assert.ok(!callsOf(world).some((call) => call.kind === 'permissions' || call.kind === 'stream'), 'no probe and no seed run');
});

test('X10: SUCCESS with an empty response and a quota line on stderr fails with quota_exhausted', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t, { fixture: '1.5.25/F-x10-quota' });
  const { result, dir } = await seed(world);
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.slot], ['failed', 'quota_exhausted', '10:billing']);
  assert.equal(ledgerFiles(world).length, 0);
  await assertNoLeak(dir);
});

test('X12: an init that names a repository agent stops the seed before the prompt with profile_unconfirmed', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t, { fixture: '1.5.25/F-x12-agent' });
  const { result, dir } = await seed(world);
  assert.deepEqual([result.outcome.state, result.outcome.failureClass, result.slot], ['failed', 'profile_unconfirmed', '3:profile_unconfirmed']);
  assert.equal(result.facts.promptSent, false);
  assert.deepEqual([result.facts.pluginStop.reason, result.facts.pluginStop.signal], ['init_check', 'SIGINT']);
  assert.ok(result.facts.confirmation.problems.some((entry) => entry.fact === 'init.agent'));
  assert.ok(readFileSync(join(dir, 'events.ndjson'), 'utf8').includes('"kind":"init"'), 'agy started and wrote its init');
  // WHY: the fake records a stream call only once stdin ends, so no record means that agy never received the user event.
  assert.ok(!callsOf(world).some((call) => call.kind === 'stream'), 'agy received no user event');
  await assertNoLeak(dir);
});

test('Consent end to end: the seed run receives exactly the bytes of the pending handoff file as its one user event', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t);
  const { handoff } = await seed(world);
  assert.ok(handoff.includes(MARKER), 'the handoff carries the transcript text');
  const [run] = callsOf(world).filter((call) => call.kind === 'stream');
  assert.equal(run.stdin, encodeTurn(handoff));
});

test('a confirmed transfer runs the seed worker with the personal-account permissions answer', async (t) => {
  const userDeny = 'unsandboxed(fixture-deny)';
  const world = seedWorld(t, { userSettings: JSON.stringify({ permissions: { deny: [userDeny] } }) });
  assert.ok(openRoot(world.stateRoot, { create: true }).ok);
  const call = Object.freeze({
    stateRoot: world.stateRoot, sessionId: SESSION, workspace: workspaceKey(world.repo),
    cwd: world.repo, env: world.env, nowMs: Date.now(),
  });
  const shown = await previewTransfer(call, { source: world.transcript, fresh: false });
  assert.equal(shown.form, 'preview', shown.error?.message);
  const handoff = readFileSync(shown.handoffPath, 'utf8');
  const saved = { ...process.env };
  const launched = await (async () => {
    Object.assign(process.env, world.env);
    try {
      return await confirmTransfer(call, shown.record.transferId);
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  })();
  assert.equal(launched.form, 'launched', launched.error?.message);
  assert.ok(await settleJobs(world.stateRoot), 'the seed worker ended');
  const dir = launched.jobDir;
  const result = readJson(join(dir, 'result.json'));
  assert.equal(result?.outcome.state, 'completed', result?.outcome?.message);
  const probe = readJson(join(dir, 'probe.json')).facts;
  assert.equal(probe.confirmation.ok, true);
  assert.deepEqual(probe.expectedDeny, [...SEED_DENY, userDeny]);
  assert.deepEqual(probe.globalDeny, SEED_DENY.filter((rule) => rule !== 'unsandboxed(*)'));
  const calls = callsOf(world);
  assert.deepEqual(calls.map(({ kind }) => kind), ['version', 'permissions', 'stream']);
  assert.equal(calls.at(-1).stdin, encodeTurn(handoff));
  await assertNoLeak(dir);
});

test('Seed profile: seven fixed denies and the user denies, --disable-slash-commands, no --mode and the repository root as cwd', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t, { userSettings: JSON.stringify({ permissions: { deny: ['read_url(https://example.invalid/*)'] } }) });
  const { dir } = await seed(world);
  const overlay = readJson(join(dir, 'profile.json'));
  assert.deepEqual(overlay.permissions.deny, [...SEED_DENY, 'read_url(https://example.invalid/*)']);
  assert.deepEqual([overlay.agentMode, overlay.toolPermission, overlay.allowNonWorkspaceAccess], ['', 'request-review', false]);
  const [run] = callsOf(world).filter((call) => call.kind === 'stream');
  assert.ok(run.argv.includes('--disable-slash-commands'));
  assert.ok(!run.argv.includes('--mode') && !run.argv.includes('--json-schema') && !run.argv.includes('--conversation'));
  assert.equal(run.argv[run.argv.indexOf('--print-timeout') + 1], '3m');
  assert.equal(run.cwd, readJson(join(dir, 'request.json')).workspaceRoot);
});

test('Seed copies end to end: handoff.txt and prompt.ndjson leave after the worker run; result.json keeps size and digest; events.ndjson holds no sent text', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t);
  const { handoff, dir, result } = await seed(world);
  assert.ok(!existsSync(join(dir, 'handoff.txt')) && !existsSync(join(dir, 'prompt.ndjson')));
  assert.deepEqual(result.handoff, { bytes: Buffer.byteLength(handoff), digest: sha256(handoff) });
  assert.deepEqual(result.prompt, { bytes: Buffer.byteLength(encodeTurn(handoff)), digest: sha256(encodeTurn(handoff)) });
  assert.ok(!readFileSync(join(dir, 'events.ndjson'), 'utf8').includes(MARKER));
});

test('Resume candidates: the conversation of a completed seed is never a candidate of task-resume-candidate', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t);
  const { result } = await seed(world);
  assert.equal(result.outcome.state, 'completed');
  const listed = companion(world, 'task-resume-candidate', ['--json']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), { ok: true, available: false, candidate: null });
});

test('Transfer lease: the seed worker holds it whenever it holds a run slot, takes it first and releases both after containment', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t, { extra: { FAKE_AGY_DELAY_MS: '200' } });
  const { transferId } = preview(world);
  const key = readdirSync(join(world.stateRoot, 'workspaces'))[0];
  const held = () => ({
    transfer: existsSync(join(world.stateRoot, 'workspaces', key, 'leases')) && readdirSync(join(world.stateRoot, 'workspaces', key, 'leases')).some((name) => name.startsWith('transfer-')),
    run: existsSync(join(world.stateRoot, 'leases')) && readdirSync(join(world.stateRoot, 'leases')).some((name) => /^run-\d+\.json$/.test(name)),
  });
  const samples = [];
  const sampler = setInterval(() => samples.push(held()), 10);
  t.after(() => clearInterval(sampler));
  const confirmed = startNode(COMPANION, ['transfer', '--state-root', world.stateRoot, '--session', SESSION, '--args', `--confirm ${transferId}`], { cwd: world.repo, env: world.env, stdio: 'ignore' });
  await new Promise((resolve) => confirmed.once('exit', resolve));
  assert.ok(await settleJobs(world.stateRoot), 'the seed worker ended');
  clearInterval(sampler);
  assert.ok(samples.some((sample) => sample.run && sample.transfer), 'the sampler saw the run');
  assert.ok(samples.every((sample) => !sample.run || sample.transfer), 'no run slot without the transfer lease');
  assert.ok(samples.findIndex((sample) => sample.transfer) <= samples.findIndex((sample) => sample.run), 'the transfer lease comes first');
  assert.deepEqual(held(), { transfer: false, run: false }, 'both leases are gone after containment');
  assert.equal(readJson(join(jobDirs(world.stateRoot)[0], 'result.json')).outcome.state, 'completed');
});

test('Retention: the reaper turns the raw logs of a dead seed worker into reap- copies, and no raw log stays', { skip: !POSIX }, async (t) => {
  const world = seedWorld(t, { extra: { FAKE_AGY_MODE: 'F-log-writer', FAKE_AGY_TRUNCATE: '2', FAKE_AGY_HANG: '1' } });
  const { transferId } = preview(world);
  const launched = companion(world, 'transfer', ['--args', `--confirm ${transferId}`]);
  assert.equal(launched.status, 0, launched.stderr);
  const dir = await waitFor(() => jobDirs(world.stateRoot).find((candidate) => readJson(join(candidate, 'state.json'))?.agy?.pid), 20_000);
  assert.ok(dir, 'the seed run started');
  assert.ok(await waitFor(() => callsOf(world).some((call) => call.kind === 'stream'), 10_000));
  const { workerPid } = readJson(join(dir, 'launch.json'));
  const agyPid = readJson(join(dir, 'state.json')).agy.pid;
  process.kill(workerPid, 'SIGKILL');
  assert.ok(await waitFor(() => !alive(workerPid), 5000));
  const key = readJson(join(dir, 'request.json')).workspaceKey;
  const jobId = readJson(join(dir, 'request.json')).jobId;
  const reaped = runNode(COMPANION, ['reap', '--state-root', world.stateRoot, '--workspace', key, '--job', jobId], { cwd: world.repo, env: world.env });
  assert.equal(reaped.status, 0, reaped.stderr);
  assert.ok(await waitFor(() => existsSync(join(dir, 'reap-drain.json')), 20_000), 'the reaper stopped the run');
  assert.ok(await waitFor(() => !alive(agyPid), 5000), 'agy ended');
  assert.ok(existsSync(join(dir, 'reap-agy-log.txt')), 'the reaper wrote the masked copy');
  assert.ok(!existsSync(join(dir, 'agy.log')) && !existsSync(join(dir, 'probe.log')), 'no raw log stays after the reap');
  assert.ok(!readFileSync(join(dir, 'reap-agy-log.txt'), 'utf8').includes('fixture.person@example.invalid'), 'the copy masks the account address');
  assert.equal(readJson(join(dir, 'reap.json')).failureClass, 'worker_lost');
});

test('Disclosure: setup prints the gate disclosure at enable and stores the gate disclosure version in gate.json', { skip: !POSIX }, (t) => {
  const world = seedWorld(t);
  const temp = join(world.base, 'tmp');
  mkdirSync(temp);
  openRoot(world.stateRoot, { create: true });
  // WHY: the gate needs hooks that ran in this session and a temporary folder that does not cover the data folder.
  createStartRecord(world.stateRoot, SESSION, { schemaVersion: 1, sessionId: SESSION, source: 'startup', transcriptPath: null, scratchpadDir: null, cwd: world.repo, workspaceKey: null, hostPid: process.pid, at: new Date().toISOString() });
  // WHY: the probe mode of the setup package answers the help, ACP, models and usage probes of setup at once.
  const enabled = runNode(COMPANION, ['setup', '--state-root', world.stateRoot, '--session', SESSION, '--args', '--enable-review-gate'], { cwd: world.repo, env: { ...world.env, TMPDIR: temp, FAKE_AGY_MODE: 'P-probes' } });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /^Review gate on for .+\/repo\. Failure policy: block\.$/m);
  assert.match(enabled.stdout, /^Run \/agy:setup --disable-review-gate to turn the gate off\.$/m);
  const key = readdirSync(join(world.stateRoot, 'workspaces'))[0];
  assert.equal(readJson(join(world.stateRoot, 'workspaces', key, 'gate.json')).disclosureVersion, version('gate'));
});
