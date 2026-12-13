// SPDX-License-Identifier: Apache-2.0
/** @file Checks the session folder, the clear halves and the links that the real hook entries write, and the isolation of SessionEnd. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { lineage } from '../plugins/agy/scripts/lib/session-links.mjs';
import { readLinkRecords, readStartRecords } from '../plugins/agy/scripts/lib/state-sessions.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { seeded } from './generators.mjs';
import { checkEndRecord, checkLink, clearHalves, endInput, hostStep, runHost, sessionsDir, slowStartEnv, startInput, uuidOf, withinEndDeadline } from './fixtures/state/A-hook-inputs.mjs';
import { settleLeaks } from './B-hermetic.test.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';

const linkOf = (runtime, sessionId) => readJson(join(sessionsDir(runtime), sessionId, 'link.json'));

const startOf = (runtime, sessionId) => readJson(join(sessionsDir(runtime), sessionId, 'start-1.json'));

const clearSteps = (runtime, ended, started, endFirst, gapMs = 0) => {
  const end = hostStep(runtime, 'SessionEnd', endInput({ sessionId: ended, reason: 'clear', cwd: runtime.repo }));
  const start = hostStep(runtime, 'SessionStart', startInput({ sessionId: started, source: 'clear', cwd: runtime.repo }));
  return endFirst ? [end, { ...start, delayMs: gapMs }] : [start, { ...end, delayMs: gapMs }];
};

// WHY: a SessionEnd entry that a loaded machine starts late passes its 800 ms deadline and rightly skips its half, its record and the pairing; only an entry within the deadline must leave them, and no late entry may leave a wrong link.
test('/clear pairing: the real entries link the new session to the ended one in both hook orders', async (t) => {
  const runtime = makeRuntime(t);
  const random = seeded(1101);
  for (const endFirst of [true, false]) {
    const [ended, started] = [uuidOf(random), uuidOf(random)];
    const { hostPid, results } = await runHost(clearSteps(runtime, ended, started, endFirst, 150));
    results.forEach((result) => assert.equal(result.status, 0, result.stderr));
    const end = results[endFirst ? 0 : 1];
    assert.equal(startOf(runtime, started).hostPid, hostPid);
    checkEndRecord(end, readJson(join(sessionsDir(runtime), ended, 'end-1.json')), 'end record', (record) => assert.equal(record.reason, 'clear'));
    const claimed = clearHalves(runtime).filter((name) => name.includes(started) || name.includes(ended)).map((name) => name.endsWith('.claimed'));
    const linked = checkLink(end, startOf(runtime, started), linkOf(runtime, started), (link) => {
      assert.equal(link.predecessorId, ended);
      assert.equal(link.hostPid, hostPid);
      assert.equal(link.clearedAtMs, Math.min(link.endHalfAtMs, link.startHalfAtMs));
      assert.equal(link.completedBy, endFirst ? 'SessionStart' : 'SessionEnd');
      assert.deepEqual(link.lineage, [{ sessionId: ended, boundMs: link.clearedAtMs }]);
      assert.deepEqual(claimed, [true, true]);
    });
    if (!linked) assert.ok(claimed.every((value) => !value), 'no half is claimed without a link');
  }
});

test('/clear pairing: two entries of one /clear at the same moment create exactly one link', async (t) => {
  const runtime = makeRuntime(t);
  for (let round = 0; round < 3; round += 1) {
    const random = seeded(1102 + round);
    const [ended, started] = [uuidOf(random), uuidOf(random)];
    const { results } = await runHost(clearSteps(runtime, ended, started, true), { concurrent: true });
    results.forEach((result) => assert.equal(result.status, 0, result.stderr));
    checkLink(results[0], startOf(runtime, started), linkOf(runtime, started), (link) => assert.equal(link.predecessorId, ended));
  }
});

test('SessionEnd deadline: an entry whose startup passes its deadline skips its end half, its end record and the pairing, and exits 0', async (t) => {
  const runtime = makeRuntime(t);
  const random = seeded(1109);
  const [ended, started] = [uuidOf(random), uuidOf(random)];
  const late = clearSteps(runtime, ended, started, false, 150);
  const { results } = await runHost([late[0], { ...late[1], env: { ...late[1].env, ...slowStartEnv(1000) } }]);
  results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  assert.equal(results[1].stdout, '');
  assert.ok(!withinEndDeadline(results[1]), `the delayed entry ran ${Math.round(results[1].durationMs)} ms`);
  assert.equal(existsSync(join(sessionsDir(runtime), ended)), false, 'no end record');
  assert.deepEqual(clearHalves(runtime).filter((name) => name.includes(ended)), [], 'no end half');
  assert.equal(linkOf(runtime, started), undefined, 'no link');
  const startHalves = clearHalves(runtime).filter((name) => name.includes(started));
  assert.equal(startHalves.length, 1);
  assert.ok(!startHalves[0].endsWith('.claimed'), 'the start half stays unclaimed');
});

test('/clear pairing: a missing end half and a half of another host process give no link', async (t) => {
  const runtime = makeRuntime(t);
  const random = seeded(1103);
  const [started, foreign] = [uuidOf(random), uuidOf(random)];
  await runHost([hostStep(runtime, 'SessionStart', startInput({ sessionId: started, source: 'clear', cwd: runtime.repo }))]);
  assert.equal(linkOf(runtime, started), undefined, 'a missing end half gives no link');
  const half = { schemaVersion: 1, side: 'end', sessionId: foreign, hostPid: 1, atMs: Date.now(), workspaceKey: null };
  mkdirSync(join(runtime.stateRoot, 'clear-halves'), { recursive: true, mode: 0o700 });
  writeFileSync(join(runtime.stateRoot, 'clear-halves', `1-end-${foreign}.json`), JSON.stringify(half));
  const second = uuidOf(random);
  await runHost([hostStep(runtime, 'SessionStart', startInput({ sessionId: second, source: 'clear', cwd: runtime.repo }))]);
  assert.equal(linkOf(runtime, second), undefined, 'another host process gives no link');
  assert.ok(clearHalves(runtime).includes(`1-end-${foreign}.json`), 'the foreign half stays unclaimed');
});

test('/clear pairing: an unread SessionEnd of a /resume, then a /clear without its end half, gives no link', async (t) => {
  const runtime = makeRuntime(t);
  const random = seeded(1104);
  const [resumed, started] = [uuidOf(random), uuidOf(random)];
  const env = { CLAUDE_CODE_SESSION_ID: resumed.toUpperCase() };
  const { results } = await runHost([
    { ...hostStep(runtime, 'SessionEnd', null, { env }), unread: true },
    hostStep(runtime, 'SessionStart', startInput({ sessionId: started, source: 'clear', cwd: runtime.repo })),
  ]);
  // WHY: the duration of an unread SessionEnd is a budget, which the SessionEnd budget test measures at the priority of a real host.
  checkEndRecord(results[0], readJson(join(sessionsDir(runtime), resumed, 'end-1.json')), 'end record', (record) => assert.equal(record.reason, 'unread'));
  assert.deepEqual(clearHalves(runtime).filter((name) => name.includes('-end-')), []);
  assert.equal(linkOf(runtime, started), undefined);
});

test('an unread SessionStart records the source unread under CLAUDE_CODE_SESSION_ID and creates no half', async (t) => {
  const runtime = makeRuntime(t);
  const id = uuidOf(seeded(1106));
  await runHost([{ ...hostStep(runtime, 'SessionStart', null, { env: { CLAUDE_CODE_SESSION_ID: id } }), unread: true }]);
  const [record] = readStartRecords(runtime.stateRoot, id);
  assert.deepEqual([record.source, record.transcriptPath, record.sessionId], ['unread', null, id]);
  assert.deepEqual(clearHalves(runtime), []);
});

test('Session folder: concurrent starts and ends keep every record; an uppercase id maps to the lowercase folder', async (t) => {
  const runtime = makeRuntime(t);
  const id = uuidOf(seeded(1107));
  const scratch = (n) => join(runtime.base, `scratch-${n}`);
  const starts = [1, 2].map((n) =>
    hostStep(runtime, 'SessionStart', startInput({ sessionId: n === 1 ? id.toUpperCase() : id, source: 'resume', cwd: runtime.repo, transcriptPath: `/t/${n}.jsonl`, scratchpadDir: scratch(n) })),
  );
  const ends = Array.from({ length: 10 }, () => hostStep(runtime, 'SessionEnd', endInput({ sessionId: id, reason: 'other' })));
  const { results } = await runHost([...starts, ...ends], { concurrent: true });
  results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  const folder = readdirSync(join(sessionsDir(runtime), id));
  assert.equal(folder.filter((name) => name.startsWith('start-')).length, 2);
  // WHY: an entry that a loaded machine starts too slowly passes its 800 ms deadline and rightly skips its record; every entry within the deadline keeps its record.
  const timely = results.slice(starts.length).filter(withinEndDeadline).length;
  assert.ok(folder.filter((name) => name.startsWith('end-')).length >= timely, `${timely} timely ends`);
  assert.ok(folder.filter((name) => name.startsWith('end-')).length <= 10);
  assert.deepEqual(readdirSync(sessionsDir(runtime)), [id]);
  const records = readStartRecords(runtime.stateRoot, id);
  assert.equal(records.length, 2);
  assert.deepEqual(new Set(records.map((record) => record.scratchpadDir)), new Set([scratch(1), scratch(2)]));
  const newest = Math.max(...folder.filter((name) => name.startsWith('start-')).map((name) => Number(name.slice(6, -5))));
  assert.deepEqual(records[0], readJson(join(sessionsDir(runtime), id, `start-${newest}.json`)));
});

test('Lineage snapshot: a forged link record counts as absent with a notice', { skip: !POSIX }, (t) => {
  const runtime = makeRuntime(t);
  const [a, b] = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
  const valid = { schemaVersion: 1, sessionId: b, predecessorId: a, clearedAtMs: 1, lineage: [{ sessionId: a, boundMs: 1 }], hostPid: 9, endHalfAtMs: 1, startHalfAtMs: 2, completedBy: 'SessionStart' };
  const folder = join(sessionsDir(runtime), b);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const forgeries = [
    { ...valid, predecessorId: 'session-1' },
    { ...valid, schemaVersion: 2 },
    { ...valid, sessionId: a },
    { ...valid, lineage: Array.from({ length: 33 }, () => ({ sessionId: a, boundMs: 1 })) },
  ];
  for (const forged of forgeries) {
    writeFileSync(join(folder, 'link.json'), JSON.stringify(forged));
    const read = readLinkRecords(runtime.stateRoot, b);
    assert.deepEqual(read.links, []);
    assert.equal(read.notices.length, 1);
    assert.deepEqual(lineage(b, read.links).predecessors, []);
  }
  writeFileSync(join(runtime.base, 'outside.json'), JSON.stringify(valid));
  writeFileSync(join(folder, 'link.json'), JSON.stringify(valid));
  assert.deepEqual(readLinkRecords(runtime.stateRoot, b.toUpperCase()).links, [valid]);
  const other = join(sessionsDir(runtime), 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  mkdirSync(other);
  symlinkSync(join(runtime.base, 'outside.json'), join(other, 'link.json'));
  assert.match(readLinkRecords(runtime.stateRoot, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc').notices[0], /\(link\)/);
});

const digestTree = (dir) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      return `${name}:${lstatSync(path).isDirectory() ? 'folder' : createHash('sha256').update(readFileSync(path)).digest('hex')}`;
    })
    .join('\n');

test('SessionEnd isolation: an ending session touches no job folder, leaves every job process alive and writes only its own records', async (t) => {
  const runtime = makeRuntime(t);
  const random = seeded(1108);
  const [a, b] = [uuidOf(random), uuidOf(random)];
  const jobProcesses = [a, b].map(() => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' }));
  // WHY: the fake job processes belong to the test, so the census of the runtime ends them without counting them as leaks.
  runtime.extraPids.push(...jobProcesses.map((child) => child.pid));
  t.after(() => jobProcesses.forEach((child) => child.kill('SIGKILL')));
  mkdirSync(runtime.stateRoot, { recursive: true, mode: 0o700 });
  const jobs = join(runtime.stateRoot, 'workspaces', 'w', 'jobs');
  [a, b].forEach((owner, at) => {
    const dir = join(jobs, `review-mit0000${at}-aaaaaa`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ kind: 'review', sessionId: owner }));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ state: 'running', phase: 'agent', worker: { pid: jobProcesses[at].pid } }));
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ workerPid: jobProcesses[at].pid }));
  });
  const before = digestTree(join(runtime.stateRoot, 'workspaces'));
  const runs = [];
  for (const reason of ['clear', 'logout', 'prompt_input_exit', 'resume', 'other']) {
    const { results } = await runHost([hostStep(runtime, 'SessionEnd', endInput({ sessionId: a, reason }))]);
    assert.equal(results[0].status, 0, results[0].stderr);
    assert.equal(results[0].stdout, '');
    runs.push({ reason, run: results[0] });
  }
  assert.equal(digestTree(join(runtime.stateRoot, 'workspaces')), before);
  jobProcesses.forEach((child) => assert.equal(child.exitCode, null, 'the job process still runs'));
  // WHY: an entry past its 800 ms deadline rightly writes no record, and the next record takes the next free number, so the names stay gapless.
  const records = existsSync(join(sessionsDir(runtime), a)) ? readdirSync(join(sessionsDir(runtime), a)).sort() : [];
  const timely = runs.filter(({ run }) => withinEndDeadline(run)).length;
  assert.deepEqual(records, Array.from({ length: records.length }, (_, n) => `end-${n + 1}.json`), 'only numbered end records');
  assert.ok(records.length >= timely && records.length <= runs.length, `${records.length} end records for ${timely} runs within the deadline`);
  const sides = clearHalves(runtime).map((name) => name.split('-').slice(1, 2)[0]);
  assert.ok(sides.length <= 1 && sides.every((side) => side === 'end'), `at most the one end half of the clear: ${sides}`);
  if (withinEndDeadline(runs.find(({ reason }) => reason === 'clear').run)) assert.deepEqual(sides, ['end'], 'the clear within its deadline wrote its end half');
  const sources = ['session-records', 'state-sessions', 'session-links', 'state', 'workspace'].map((name) => readFileSync(join(PLUGIN_ROOT, 'scripts', 'lib', `${name}.mjs`), 'utf8'));
  sources.forEach((source) => assert.doesNotMatch(source, /node:child_process|\.\/process\.mjs|\.\/reaper\.mjs|\.\/state-prune\.mjs/));
});

const terminalStates = new Set(['completed', 'degraded', 'partial', 'failed', 'cancelled']);
const jobFolder = (runtime, jobId) => jobDirs(runtime.stateRoot).find((dir) => dir.endsWith(jobId));

test('Follow-up lineage: after /clear the resume candidate and an earlier ticket use the lineage', { skip: !POSIX, timeout: 60_000 }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/D-t1-inside-write' });
  const random = seeded(1120);
  const [first, second, stranger] = [uuidOf(random), uuidOf(random), uuidOf(random)];
  const scratch = join(runtime.base, 'scratch');
  mkdirSync(scratch);
  await runHost([hostStep(runtime, 'SessionStart', startInput({ sessionId: first, source: 'startup', cwd: runtime.repo, scratchpadDir: scratch }))], { lowered: false });
  if (startOf(runtime, first)?.scratchpadDir !== scratch) {
    t.skip(`the SessionStart recorded ${startOf(runtime, first)?.source} and no scratchpad, so no ticket can be minted`);
    return;
  }
  const mint = (name, text) => {
    writeFileSync(join(scratch, name), text);
    const run = runCompanion(runtime, ['task-ticket', '--state-root', runtime.stateRoot, '--session', first, '--args-file', join(scratch, name), '--fresh', '--json']);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    return JSON.parse(run.stdout).ticket.jobId;
  };
  const task = (session, ticket) => runCompanion(runtime, ['task', '--state-root', runtime.stateRoot, '--session', session, '--ticket', ticket, '--json']);
  const ended = async (jobId) => {
    assert.ok(await waitFor(() => terminalStates.has(readJson(join(jobFolder(runtime, jobId) ?? runtime.base, 'state.json'))?.state), 20_000), `${jobId} ended`);
    assert.ok(await waitFor(() => !existsSync(join(runtime.stateRoot, 'live', `${jobId}.json`)), 10_000), `${jobId} left the live index`);
  };
  const done = mint('agy-args-done.txt', 'fix the parser');
  assert.equal(task(first, done).status, 0);
  await ended(done);
  const conversationId = readJson(join(jobFolder(runtime, done), 'result.json')).facts.conversationId;
  const earlier = mint('agy-args-later.txt', 'fix the lexer');
  // WHY: the lineage needs the link, so this /clear runs at the priority of a real host; an entry that still misses its bound leaves no link to follow.
  const cleared = await runHost(clearSteps(runtime, first, second, true, 100), { lowered: false });
  cleared.results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  if (!checkLink(cleared.results[0], startOf(runtime, second), linkOf(runtime, second), (link) => assert.equal(link.predecessorId, first))) {
    t.skip(`an entry of the /clear missed its bound: the SessionEnd ran ${Math.round(cleared.results[0].durationMs)} ms and the start recorded ${startOf(runtime, second)?.source}, so /clear left no link to follow`);
    return;
  }
  const candidateOf = (session) => JSON.parse(runCompanion(runtime, ['task-resume-candidate', '--state-root', runtime.stateRoot, '--session', session, '--json']).stdout);
  const linked = candidateOf(second);
  assert.deepEqual([linked.available, linked.candidate?.jobId, linked.candidate?.conversationId], [true, done, conversationId], 'the successor finds the job of its predecessor');
  assert.equal(candidateOf(stranger).candidate, null, 'a session outside the lineage finds none');
  const refused = task(stranger, earlier);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).error.type, 'launch_unauthorized', 'a session outside the lineage cannot consume the ticket');
  const accepted = task(second, earlier);
  assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
  assert.equal(JSON.parse(accepted.stdout).job.id, earlier, 'the successor consumes the ticket that its predecessor minted');
  await ended(earlier);
  assert.deepEqual(await settleLeaks(runtime), []);
});
