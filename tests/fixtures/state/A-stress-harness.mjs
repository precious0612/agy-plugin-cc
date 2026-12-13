// SPDX-License-Identifier: Apache-2.0
/** @file Runs one writer, one fake worker or one shared-index writer of the state-root stress test as its own process. */

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { cancelTarget, selectJobs } from '../../../plugins/agy/scripts/lib/job-control.mjs';
import { observeJob } from '../../../plugins/agy/scripts/lib/job-reader.mjs';
import { lineage } from '../../../plugins/agy/scripts/lib/session-links.mjs';
import { readLinks } from '../../../plugins/agy/scripts/lib/state-sessions.mjs';
import { prune } from '../../../plugins/agy/scripts/lib/state-prune.mjs';
import { SCHEMA_VERSION, createExclusive, createTerminal, newJobId, readJobFiles, writeAtomic, writeTerminal } from '../../../plugins/agy/scripts/lib/state.mjs';
import { PLUGIN_ROOT } from '../../helpers.mjs';
import { seeded } from '../../generators.mjs';
import { endInput, linkRequired, startInput, uuidOf } from './A-hook-inputs.mjs';

const HARNESS = fileURLToPath(import.meta.url);
const SESSION_HOOK = join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs');
const OPERATIONS = 30;
const LAUNCH_CAP = 4;

/** The record readers that the prune of the stress test consults instead of the stubs of other packages. */
export const STRESS_SOURCES = { listLive: () => ({ entries: [], invalid: [] }), listLeases: () => [], readGate: () => ({ status: 'absent', value: null, problem: null }), pruneSessionFiles: () => [] };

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
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: context.data, AGY_STRESS_INPUT: JSON.stringify(input) };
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
    const ended = runHook(context, 'SessionEnd', endInput({ sessionId: context.session, reason: 'clear', cwd: context.cwd }));
    runHook(context, 'SessionStart', startInput({ sessionId: next, source: 'clear', cwd: context.cwd }));
    // WHY: an entry that misses its bound rightly writes no half, and the unclaimed half of such a pair makes the next pairs of this host ambiguous, which yields no link; so only clean pairs of a writer without such a half must yield the link, and no pair may yield a wrong link.
    const startRecord = join(context.root, 'sessions', next, 'start-1.json');
    const started = existsSync(startRecord) ? JSON.parse(readFileSync(startRecord, 'utf8')) : undefined;
    const clean = linkRequired(ended, started);
    log(context.logPath, { type: 'link', sessionId: next, predecessorId: context.session, required: clean && !context.degradedClear });
    return { ...context, session: next, degradedClear: context.degradedClear || !clean };
  },
  droppedEnd: (context) => {
    const next = uuidOf(context.random);
    runHook(context, 'SessionStart', startInput({ sessionId: next, source: 'clear', cwd: context.cwd }), { otherHost: true });
    log(context.logPath, { type: 'nolink', sessionId: next });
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
  const context = { root, key, cwd, data, logPath, random, session: uuidOf(random), launches: 0, degradedClear: false };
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
