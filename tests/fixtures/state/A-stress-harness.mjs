// SPDX-License-Identifier: Apache-2.0
/** @file Provides the harness for the state-root stress test. */

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { cancelTarget, selectJobs } from '../../../plugins/agy/scripts/lib/job-control.mjs';
import { observeJob } from '../../../plugins/agy/scripts/lib/job-reader.mjs';
import { PAIR_WINDOW_MS, lineage } from '../../../plugins/agy/scripts/lib/session-links.mjs';
import { readLinks } from '../../../plugins/agy/scripts/lib/state-sessions.mjs';
import { prune } from '../../../plugins/agy/scripts/lib/state-prune.mjs';
import { SCHEMA_VERSION, createExclusive, createTerminal, newJobId, readJobFiles, writeAtomic, writeTerminal } from '../../../plugins/agy/scripts/lib/state.mjs';
import { PLUGIN_ROOT } from '../../helpers.mjs';
import { seeded } from '../../generators.mjs';
import { endInput, startInput, uuidOf, withinEndDeadline } from './A-hook-inputs.mjs';

const HARNESS = fileURLToPath(import.meta.url);
const SESSION_HOOK = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');
const OPERATIONS = 30;
const LAUNCH_CAP = 4;

/** The record readers that the prune of the stress test consults instead of the stubs of other packages. */
export const STRESS_SOURCES = { listLive: () => ({ entries: [], invalid: [] }), listLeases: () => [], readGate: () => ({ status: 'absent', value: null, problem: null }), pruneSessionFiles: () => [] };

/**
 * Determines whether a clear pair ran within its bounds and wrote the expected records.
 *
 * A resumed session can already have end records, so only records created by this run count.
 *
 * @param {object} facts - The observations from the pair.
 * @param {{durationMs: number}} facts.endRun - The SessionEnd run duration.
 * @param {Readonly<Record<string, {reason: string | null}>>} facts.endRecordsBefore - End records by filename before SessionEnd.
 * @param {Readonly<Record<string, {reason: string | null}>>} facts.endRecordsAfter - End records by filename after SessionEnd.
 * @param {{source: string | null} | undefined} facts.startRecord - The new session's first start record.
 * @param {number} facts.elapsedMs - Wall-clock milliseconds from the start of SessionEnd through the end of SessionStart.
 * @returns {boolean} Whether the pair is clean.
 */
export const isCleanPair = ({ endRun, endRecordsBefore, endRecordsAfter, startRecord, elapsedMs }) => {
  const added = Object.keys(endRecordsAfter).filter((name) => !Object.hasOwn(endRecordsBefore, name));
  return (
    withinEndDeadline(endRun) &&
    added.length === 1 &&
    endRecordsAfter[added[0]].reason === 'clear' &&
    startRecord?.source === 'clear' &&
    elapsedMs >= 0 &&
    elapsedMs <= PAIR_WINDOW_MS
  );
};

/**
 * Checks one writer's clear links and counts its exact and relaxed pairs.
 *
 * A degraded pair can leave a half that affects later pairs. Such links can name a session from
 * anywhere in the writer's history, including a session logged after the pair being checked.
 *
 * @param {ReadonlyArray<{type: string, sessionId?: string, predecessorId?: string, clean?: boolean}>} entries - The writer's log in order.
 * @param {(sessionId: string) => Pick<import('../../../plugins/agy/scripts/lib/state-sessions.mjs').SessionLink, 'predecessorId' | 'clearedAtMs' | 'endHalfAtMs' | 'startHalfAtMs'> | undefined} readLink - Returns the session's link if present.
 * @returns {{violations: {sessionId: string, reason: string}[], exactPairs: number, relaxedPairs: number}} The violations and pair counts.
 * @throws {Error} If the supplied link reader throws.
 */
export const checkWriterLinks = (entries, readLink) => {
  const sessions = new Set(entries.flatMap(({ sessionId, predecessorId }) => [sessionId, predecessorId]).filter((id) => id !== undefined));
  const firstDegraded = entries.findIndex(({ type, clean }) => type === 'clear' && !clean);
  const exactEnd = firstDegraded === -1 ? entries.length : firstDegraded;
  const exactPairs = entries.slice(0, exactEnd).filter(({ type }) => type === 'clear').length;
  const relaxedPairs = entries.slice(exactEnd).filter(({ type }) => type === 'clear').length;

  const violations = entries.flatMap(({ type, sessionId, predecessorId }, index) => {
    if (type !== 'clear' && type !== 'droppedEnd') return [];
    const link = readLink(sessionId);
    if (type === 'droppedEnd') {
      return link === undefined ? [] : [{ sessionId, reason: 'droppedEnd session has a link' }];
    }

    const exact = index < exactEnd;
    if (link === undefined) {
      return exact ? [{ sessionId, reason: 'missing link for an exact pair' }] : [];
    }

    return [
      exact && link.predecessorId !== predecessorId && 'wrong predecessor for an exact pair',
      !sessions.has(link.predecessorId) && 'predecessor is outside the writer session history',
      link.predecessorId === sessionId && 'link names its own session',
      link.clearedAtMs !== Math.min(link.endHalfAtMs, link.startHalfAtMs) && 'clearedAtMs differs from the earlier half time',
    ]
      .filter(Boolean)
      .map((reason) => ({ sessionId, reason }));
  });
  return { violations, exactPairs, relaxedPairs };
};

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const log = (path, entry) => appendFileSync(path, `${JSON.stringify(entry)}\n`);

const jobsDir = (root, key) => join(root, 'workspaces', key, 'jobs');

const viewsOf = (root, key, logPath) =>
  (existsSync(jobsDir(root, key)) ? readdirSync(jobsDir(root, key)).filter((name) => !name.startsWith('.')) : []).map((id) => {
    const observed = observeJob(join(jobsDir(root, key), id), id, { write: true, identityRead: false });
    if (observed.records.unreadable.length > 0) log(logPath, { type: 'violation', jobId: id, unreadable: observed.records.unreadable });
    return observed.view;
  });

// WHY: an extra host process gives the entry another parent, as the host of another /clear would be.
const VIA_OTHER_HOST = `const { spawnSync } = require('node:child_process');
const run = spawnSync(process.execPath, process.argv.slice(1), { input: process.env.AGY_STRESS_INPUT, stdio: ['pipe', 'inherit', 'inherit'] });
process.exit(run.status ?? 1);`;

const runHook = (context, event, input, { otherHost = false } = {}) => {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: context.data, CLAUDE_CODE_SESSION_ID: input.session_id, AGY_STRESS_INPUT: JSON.stringify(input) };
  const args = otherHost ? ['-e', VIA_OTHER_HOST, SESSION_HOOK, event] : [SESSION_HOOK, event];
  const started = performance.now();
  const run = spawnSync(process.execPath, args, { env, input: JSON.stringify(input), cwd: context.cwd, encoding: 'utf8' });
  if (run.status !== 0 || run.stderr) log(context.logPath, { type: 'violation', hook: event, status: run.status, stderr: run.stderr });
  return { durationMs: performance.now() - started };
};

const launch = (context) => {
  const id = newJobId('review');
  const dir = join(jobsDir(context.root, context.key), id);
  mkdirSync(dir, { mode: 0o700 });
  const createdAt = new Date().toISOString();
  createExclusive(join(dir, 'request.json'), { schemaVersion: SCHEMA_VERSION, jobId: id, kind: 'review', sessionId: context.session, workspaceKey: context.key, createdAt });
  writeAtomic(join(dir, 'state.json'), { schemaVersion: SCHEMA_VERSION, jobId: id, state: 'queued', phase: 'queued', createdAt, updatedAt: createdAt });
  const delayMs = 50 + Math.floor(context.random() * 450);
  const worker = spawn(process.execPath, [HARNESS, 'worker', dir, String(delayMs)], { stdio: 'ignore', detached: true });
  worker.unref();
  createExclusive(join(dir, 'launch.json'), { schemaVersion: SCHEMA_VERSION, workerPid: worker.pid, spawnedAt: createdAt, ackDeadline: createdAt });
  log(context.logPath, { type: 'launch', jobId: id, sessionId: context.session, workerPid: worker.pid });
};

const lineageOf = (context) => lineage(context.session, readLinks(context.root, context.session));

const endRecords = (dir) =>
  Object.fromEntries(
    (existsSync(dir) ? readdirSync(dir) : [])
      .filter((name) => /^end-\d+\.json$/.test(name))
      .map((name) => [name, JSON.parse(readFileSync(join(dir, name), 'utf8'))]),
  );

const operations = {
  launch: (context) => (context.launches < LAUNCH_CAP ? (launch(context), { ...context, launches: context.launches + 1 }) : context),
  status: (context) => {
    selectJobs(viewsOf(context.root, context.key, context.logPath), lineageOf(context), null, 'status');
    return context;
  },
  wait: (context) => {
    const ids = existsSync(jobsDir(context.root, context.key)) ? readdirSync(jobsDir(context.root, context.key)) : [];
    const id = ids[Math.floor(context.random() * ids.length)];
    const until = Date.now() + 2000;
    while (id && Date.now() < until && !observeJob(join(jobsDir(context.root, context.key), id), id, { write: true, identityRead: false }).view.terminal) sleep(100);
    return context;
  },
  result: (context) => {
    selectJobs(viewsOf(context.root, context.key, context.logPath), lineageOf(context), null, 'result');
    return context;
  },
  cancel: (context) => {
    const target = cancelTarget(viewsOf(context.root, context.key, context.logPath), lineageOf(context), null);
    if (target.ok) createExclusive(join(jobsDir(context.root, context.key), target.view.id, 'cancel.json'), { schemaVersion: SCHEMA_VERSION, requestedAt: new Date().toISOString(), requestedBy: context.session });
    return context;
  },
  clear: (context) => {
    const next = uuidOf(context.random);
    const endedDir = join(context.root, 'sessions', context.session);
    const endRecordsBefore = endRecords(endedDir);
    const startedAtMs = Date.now();
    const endRun = runHook(context, 'SessionEnd', endInput({ sessionId: context.session, reason: 'clear', cwd: context.cwd }));
    const endRecordsAfter = endRecords(endedDir);
    runHook(context, 'SessionStart', startInput({ sessionId: next, source: 'clear', cwd: context.cwd }));
    const elapsedMs = Date.now() - startedAtMs;
    const startPath = join(context.root, 'sessions', next, 'start-1.json');
    const startRecord = existsSync(startPath) ? JSON.parse(readFileSync(startPath, 'utf8')) : undefined;
    const clean = isCleanPair({ endRun, endRecordsBefore, endRecordsAfter, startRecord, elapsedMs });
    log(context.logPath, { type: 'clear', sessionId: next, predecessorId: context.session, clean });
    return { ...context, session: next };
  },
  droppedEnd: (context) => {
    const next = uuidOf(context.random);
    runHook(context, 'SessionStart', startInput({ sessionId: next, source: 'clear', cwd: context.cwd }), { otherHost: true });
    log(context.logPath, { type: 'droppedEnd', sessionId: next });
    return { ...context, session: next };
  },
  resume: (context) => {
    runHook(context, 'SessionEnd', endInput({ sessionId: context.session, reason: 'resume' }));
    runHook(context, 'SessionStart', startInput({ sessionId: context.session, source: 'resume', cwd: context.cwd }));
    return context;
  },
  prune: (context) => {
    const report = prune(context.root, context.key, Date.now(), STRESS_SOURCES);
    log(context.logPath, { type: 'prune', removed: report.removed.map((removal) => removal.path) });
    return context;
  },
};

// WHY: each session operation starts real hook entries, so their weight bounds the process load that the test adds to the suite.
const WEIGHTS = [
  ['launch', 16],
  ['status', 20],
  ['wait', 8],
  ['result', 12],
  ['cancel', 6],
  ['clear', 9],
  ['droppedEnd', 2],
  ['resume', 3],
  ['prune', 16],
];

const pick = (random) => {
  const total = WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);
  const roll = random() * total;
  return WEIGHTS.reduce((chosen, [name, weight], at) => {
    const before = WEIGHTS.slice(0, at).reduce((sum, [, w]) => sum + w, 0);
    return chosen ?? (roll < before + weight ? name : null);
  }, null);
};

const runWriter = ([root, key, cwd, data, seedText, logPath]) => {
  const random = seeded(Number(seedText));
  const context = { root, key, cwd, data, logPath, random, session: uuidOf(random), launches: 0 };
  log(logPath, { type: 'start', sessionId: context.session });
  runHook(context, 'SessionStart', startInput({ sessionId: context.session, source: 'startup', cwd }));
  const finished = Array.from({ length: OPERATIONS }).reduce((current) => operations[pick(random)](current), context);
  log(logPath, { type: 'done', sessionId: finished.session, launches: finished.launches });
};

const runWorker = ([dir, delayText]) => {
  const files = readJobFiles(dir, '');
  writeAtomic(join(dir, 'state.json'), { ...files.state, state: 'running', phase: 'agent', worker: { pid: process.pid }, updatedAt: new Date().toISOString() });
  const until = Date.now() + Number(delayText);
  while (Date.now() < until && !existsSync(join(dir, 'cancel.json'))) sleep(20);
  const final = existsSync(join(dir, 'cancel.json')) ? 'cancelled' : 'completed';
  const completedAt = new Date().toISOString();
  createTerminal(join(dir, 'result.json'), { schemaVersion: SCHEMA_VERSION, outcome: { state: final, failureClass: null }, completedAt, folderBytes: 4096 });
  writeTerminal(join(dir, 'state.json'), { ...files.state, state: final, phase: 'done', worker: { pid: process.pid }, completedAt, updatedAt: completedAt });
};

const waitForFile = (path) => {
  while (!existsSync(path)) sleep(10);
};

// WHY: the negative control keeps one shared index without a lock, and the barrier files force the losing order: A loads, B saves, A saves.
const runIndexWriter = ([indexPath, role, barrier, logPath]) => {
  const load = () => (existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : { jobs: [] });
  const id = `review-${role}`;
  if (role === 'a') {
    const loaded = load();
    writeFileSync(join(barrier, 'a-loaded'), '');
    waitForFile(join(barrier, 'b-saved'));
    writeFileSync(indexPath, JSON.stringify({ jobs: [...loaded.jobs, id] }));
  } else {
    waitForFile(join(barrier, 'a-loaded'));
    writeFileSync(indexPath, JSON.stringify({ jobs: [...load().jobs, id] }));
    writeFileSync(join(barrier, 'b-saved'), '');
  }
  log(logPath, { type: 'launch', jobId: id });
};

/**
 * Lists the job views of a workspace after the run, with the clock moved past the launch bound.
 *
 * @param {string} root - The state root.
 * @param {string} key - The workspace key.
 * @param {number} nowMs - The clock of the final reader pass.
 * @returns {import('../../../plugins/agy/scripts/lib/job-control.mjs').JobView[]} The views.
 */
export const finalViews = (root, key, nowMs) =>
  readdirSync(jobsDir(root, key))
    .filter((name) => !name.startsWith('.'))
    .map((id) => observeJob(join(jobsDir(root, key), id), id, { write: true, identityRead: false }, { nowMs }).view);

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'writer') runWriter(rest);
if (mode === 'worker') runWorker(rest);
if (mode === 'index') runIndexWriter(rest);
