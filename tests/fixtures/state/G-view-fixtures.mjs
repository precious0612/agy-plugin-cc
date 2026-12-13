// SPDX-License-Identifier: Apache-2.0
/** @file Builds the fixture state roots and view inputs of the status, result and cancel tests, with records written directly. */

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { jobDetail } from '../../../plugins/agy/scripts/lib/job-control-status.mjs';
import { openRoot } from '../../../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../../../plugins/agy/scripts/lib/workspace.mjs';
import { PLUGIN_ROOT, makeTempDir, runNode } from '../../helpers.mjs';

/** The companion entry script. */
export const COMPANION = join(PLUGIN_ROOT, 'scripts', 'agy-companion.mjs');

/** The session ids of the fixtures, in the lowercase UUID form. */
export const SESSIONS = Object.freeze({
  a: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  b: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  c: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
});

/** A conversation id in the UUID form. */
export const CONVERSATION = '0f0e0d0c-0b0a-4908-8706-050403020100';

/** The base clock of the fixtures in epoch milliseconds. */
export const BASE_MS = Date.UTC(2026, 11, 1, 12, 0, 0);

/**
 * Builds a job id of the plugin form from a kind, a creation time and a random part.
 *
 * @param {string} kind - The id prefix: review, task, gate or seed.
 * @param {number} ms - The creation time in epoch milliseconds.
 * @param {string} [random] - The random part of 6 base-36 characters.
 * @returns {string} The job id.
 */
export const jobIdOf = (kind, ms, random = 'abc123') => `${kind}-${ms.toString(36)}-${random}`;

/**
 * Creates a fixture repository and an opened state root with an empty jobs folder for the repository's workspace.
 *
 * @param {import('node:test').TestContext} t - The test context that removes the folders.
 * @returns {{base: string, repo: string, home: string, stateRoot: string, workspace: {key: string, root: string}, jobsDir: string}} The fixture folders.
 */
export const makeViewRoot = (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const stateRoot = join(base, 'data', 'agy-inline', 'state');
  mkdirSync(repo);
  mkdirSync(home);
  mkdirSync(join(base, 'data', 'agy-inline'), { recursive: true });
  openRoot(stateRoot, { create: true });
  const workspace = workspaceKey(repo);
  const jobsDir = join(stateRoot, 'workspaces', workspace.key, 'jobs');
  mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  return { base, repo, home, stateRoot, workspace, jobsDir };
};

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });

/**
 * Writes one job folder with its records into a fixture root.
 *
 * @param {ReturnType<typeof makeViewRoot>} root - The fixture root.
 * @param {object} job - The job: `id`, `kind`, `sessionId`, `createdMs`, and the optional records `request`, `state`, `result`, `reap`, `cancel`, `files`.
 * @returns {string} The job folder.
 */
export const writeJob = (root, job) => {
  const dir = join(root.jobsDir, job.id);
  const createdAt = new Date(job.createdMs).toISOString();
  mkdirSync(dir, { mode: 0o700 });
  writeJson(join(dir, 'request.json'), {
    schemaVersion: 1,
    jobId: job.id,
    kind: job.kind,
    sessionId: job.sessionId,
    workspaceKey: root.workspace.key,
    workspaceRoot: root.workspace.root,
    flags: {},
    rawArguments: '',
    model: null,
    effort: null,
    write: false,
    resume: null,
    wait: false,
    profile: 'review-read-only',
    createdAt,
    ...job.request,
  });
  if (job.state !== null) {
    writeJson(join(dir, 'state.json'), {
      schemaVersion: 1,
      jobId: job.id,
      kind: job.kind,
      sessionId: job.sessionId,
      workspaceKey: root.workspace.key,
      state: 'running',
      phase: 'running',
      createdAt,
      updatedAt: createdAt,
      worker: { pid: process.pid, pgid: null, startedAt: createdAt },
      ...job.state,
    });
  }
  for (const name of ['result', 'reap', 'cancel']) if (job[name]) writeJson(join(dir, `${name}.json`), job[name]);
  for (const [name, content] of Object.entries(job.files ?? {})) writeFileSync(join(dir, name), content);
  return dir;
};

/**
 * Builds the `result.json` of a finished job.
 *
 * @param {string} id - The job id.
 * @param {string} kind - The job kind.
 * @param {{state?: string, failureClass?: string | null, facts?: object, renderInput?: object | null, rendered?: string, qualifications?: string[]}} [fields] - The fields that differ from a completed run.
 * @returns {object} The record.
 */
export const resultRecord = (id, kind, fields = {}) => ({
  schemaVersion: 1,
  jobId: id,
  kind,
  outcome: { state: fields.state ?? 'completed', failureClass: fields.failureClass ?? null, schemaErrors: [], ...(fields.qualifications ? { qualifications: fields.qualifications } : {}) },
  renderInput: fields.renderInput ?? null,
  facts: {
    exit: { code: 0, signal: null, spawnError: null },
    conversationId: CONVERSATION,
    resultStatus: 'success',
    finishedReason: null,
    agyError: null,
    stderrTail: '',
    agyVersion: '1.5.25',
    usage: { total_tokens: 1234 },
    softDenyNotices: [],
    ...fields.facts,
  },
  rendered: fields.rendered ?? `# Fixture ${kind} result\n`,
  completedAt: new Date(BASE_MS + 60_000).toISOString(),
});

/**
 * Lists every file below a folder with its size and modification time, for a check that a call wrote nothing.
 *
 * @param {string} dir - The folder.
 * @returns {string[]} One line per file: the relative path, the size and the modification time.
 */
export const snapshot = (dir) => {
  const walk = (folder, prefix) =>
    readdirSync(folder).flatMap((name) => {
      const path = join(folder, name);
      const stats = statSync(path);
      return stats.isDirectory() ? walk(path, `${prefix}${name}/`) : [`${prefix}${name} ${stats.size} ${stats.mtimeMs}`];
    });
  return walk(dir, '').sort();
};

/**
 * Builds a detailed view for the pure renderers and the status model, with every field that the shell fills.
 *
 * @param {object} fields - The view fields that differ from an active review of this session.
 * @returns {import('../../../plugins/agy/scripts/lib/job-control-status.mjs').DetailedView} The view.
 */
export const detailedView = (fields = {}) => {
  const kind = fields.kind ?? 'review';
  const base = {
    id: jobIdOf(kind === 'task' ? 'task' : kind, BASE_MS),
    kind,
    sessionId: SESSIONS.a,
    state: 'running',
    phase: 'running',
    terminal: false,
    failureClass: null,
    conversationId: null,
    createdAt: new Date(BASE_MS).toISOString(),
    workerPid: 1,
    source: 'queued',
    facts: null,
    createdMs: BASE_MS,
    endedMs: null,
  };
  const { context, records, ...rest } = fields;
  return {
    ...base,
    detail: jobDetail(kind, records ?? {}),
    ...rest,
    context: {
      relation: 'this session',
      ownerShortId: null,
      followUps: [],
      followUpsLeftOut: 0,
      followUpTotal: 0,
      logs: [],
      workspaceRoot: '/work/repo',
      leaseHeldBy: null,
      survivors: [],
      progress: [],
      notices: [],
      ...context,
    },
  };
};

/**
 * Builds the view facts of a running job at a reference time.
 *
 * @param {object} fields - The facts that differ from a run that started 60 s before `BASE_MS`.
 * @returns {import('../../../plugins/agy/scripts/lib/job-control-status.mjs').ViewFacts} The facts.
 */
export const viewFacts = (fields = {}) => ({
  phase: 'running',
  activity: 'reading',
  phaseSince: BASE_MS - 50_000,
  lastEventAt: BASE_MS - 5000,
  eventCount: 12,
  lastStep: { index: 3, toolName: 'read_file', state: 'done', at: BASE_MS - 5000 },
  busy: null,
  quietSince: null,
  subagents: { active: 0, seen: 0 },
  usageSoFar: 500,
  runStartedAt: BASE_MS - 60_000,
  classCap: 30 * 60_000,
  quietThreshold: 5 * 60_000,
  ...fields,
});

/**
 * Runs a handler entry in this process while it captures the text that the handler writes.
 *
 * Only string writes are captured; the test runner reports through binary writes, which pass on.
 *
 * @param {() => number | Promise<number>} entry - The handler call.
 * @param {string} cwd - The working folder of the call.
 * @returns {Promise<{code: number, stdout: string, stderr: string}>} The exit status and the captured text.
 */
export const captureRun = async (entry, cwd) => {
  const out = [];
  const err = [];
  const [stdout, stderr, previous] = [process.stdout.write, process.stderr.write, process.cwd()];
  const patch = (sink, original) =>
    function write(chunk, ...rest) {
      if (typeof chunk !== 'string') return original.call(this, chunk, ...rest);
      sink.push(chunk);
      return true;
    };
  process.stdout.write = patch(out, stdout);
  process.stderr.write = patch(err, stderr);
  process.chdir(cwd);
  try {
    const code = await entry();
    return { code, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    process.chdir(previous);
  }
};

// WHY: a view test must not inherit a plugin host, a session or a shell timeout from the shell that runs it.
const HOST_VARIABLES = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CODE_SESSION_ID', 'AGYCC_DELEGATED', 'BASH_DEFAULT_TIMEOUT_MS'];

/**
 * Runs the companion in the fixture repository with a clean host environment.
 *
 * @param {ReturnType<typeof makeViewRoot>} root - The fixture root.
 * @param {string[]} args - The companion arguments after the script.
 * @param {Record<string, string>} [extra] - Further environment variables.
 * @returns {{status: number | null, stdout: string, stderr: string}} The run result.
 */
export const runView = (root, args, extra = {}) => {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARIABLES.includes(name)));
  return runNode(COMPANION, args, { cwd: root.repo, env: { ...inherited, HOME: root.home, USERPROFILE: root.home, ...extra } });
};

/**
 * Reads a JSON record, or returns undefined when it is missing.
 *
 * @param {string} path - The record path.
 * @returns {any} The record.
 */
export const readJsonIf = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
};
