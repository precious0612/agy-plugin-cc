// SPDX-License-Identifier: Apache-2.0
/** @file Checks the write disciplines of the state root: exclusive and numbered creates, terminal writes, checked reads, temporary files and crash consistency. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { prune } from '../plugins/agy/scripts/lib/state-prune.mjs';
import {
  createExclusive,
  createNumbered,
  createReapedJob,
  createTerminal,
  listTemporaries,
  readChecked,
  readJobFiles,
  writeAtomic,
  writeTerminal,
} from '../plugins/agy/scripts/lib/state.mjs';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';
import { forAll } from './generators.mjs';
import { lowPriority } from './fixtures/state/A-hook-inputs.mjs';

const POSIX = process.platform !== 'win32';
const STATE_URL = pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'state.mjs')).href;
const TEMPORARY = /^\..+\.\d+-[0-9a-f]{8}\.tmp$/;
const NO_SOURCES = { listLive: () => ({ entries: [], invalid: [] }), listLeases: () => [], readGate: () => ({ status: 'absent' }), pruneSessionFiles: () => [] };

const runScript = (source, args) =>
  new Promise((resolve) => {
    const child = lowPriority(spawn(process.execPath, ['--input-type=module', '-e', source, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }));
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('close', (status) => resolve({ status, stdout }));
  });

const withPatched = (name, replacement, action) => {
  const original = fs[name];
  fs[name] = replacement(original);
  syncBuiltinESMExports();
  try {
    return action();
  } finally {
    fs[name] = original;
    syncBuiltinESMExports();
  }
};

const temporariesIn = (dir) => readdirSync(dir).filter((name) => TEMPORARY.test(name));

test('an exclusive create admits exactly one of ten racing processes and leaves no temporary file', async (t) => {
  const dir = makeTempDir(t);
  const path = join(dir, 'reap.json');
  const script = `import { createExclusive } from '${STATE_URL}'; process.stdout.write(String(createExclusive(process.argv[1], { writer: process.pid })));`;
  const runs = await Promise.all(Array.from({ length: 10 }, () => runScript(script, [path])));
  assert.equal(runs.filter((run) => run.stdout === 'true').length, 1);
  assert.equal(runs.filter((run) => run.stdout === 'false').length, 9);
  assert.ok(Number.isInteger(JSON.parse(readFileSync(path, 'utf8')).writer));
  assert.deepEqual(temporariesIn(dir), []);
});

test('Crash consistency: a file system without hard links takes the fallback create, which still admits one writer', (t) => {
  const dir = makeTempDir(t);
  const path = join(dir, 'result.json');
  const noLinks = () => () => {
    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  };
  withPatched('linkSync', noLinks, () => {
    assert.equal(createExclusive(path, { first: true }), true);
    assert.equal(createExclusive(path, { first: false }), false);
    assert.equal(createTerminal(join(dir, 'link.json'), { linked: 1 }), true);
  });
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { first: true });
  assert.deepEqual(temporariesIn(dir), []);
});

test('a numbered create takes the highest number plus one, retries on EEXIST and stops after 16 attempts', (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'start-1.json'), '{}');
  writeFileSync(join(dir, 'start-5.json'), '{}');
  writeFileSync(join(dir, 'end-9.json'), '{}');
  assert.equal(createNumbered(dir, 'start', { n: 6 }), join(dir, 'start-6.json'));
  const taken = (original) => (from, to) => {
    if (/start-(7|8|9)\.json$/.test(to)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    return original(from, to);
  };
  assert.equal(withPatched('linkSync', taken, () => createNumbered(dir, 'start', {})), join(dir, 'start-10.json'));
  const alwaysTaken = () => () => {
    throw Object.assign(new Error('exists'), { code: 'EEXIST' });
  };
  assert.throws(() => withPatched('linkSync', alwaysTaken, () => createNumbered(dir, 'start', {})), /after 16 attempts/);
  assert.deepEqual(temporariesIn(dir), []);
});

test('Session folder: ten numbered creates at once keep every record under distinct numbers', async (t) => {
  const dir = join(makeTempDir(t), 'sessions', 'x');
  const script = `import { createNumbered } from '${STATE_URL}'; process.stdout.write(createNumbered(process.argv[1], 'end', { writer: process.pid }));`;
  const runs = await Promise.all(Array.from({ length: 10 }, () => runScript(script, [dir])));
  const paths = runs.map((run) => run.stdout);
  assert.equal(new Set(paths).size, 10);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith('end-')).sort(),
    paths.map((path) => path.slice(dir.length + 1)).sort(),
  );
});

test('terminal writes replace or create the whole record and name their temporary files with the pid and 8 hex', (t) => {
  const dir = makeTempDir(t);
  writeTerminal(join(dir, 'state.json'), { state: 'running' });
  writeTerminal(join(dir, 'state.json'), { state: 'completed' });
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).state, 'completed');
  assert.equal(createTerminal(join(dir, 'result.json'), { outcome: { state: 'completed' } }), true);
  assert.equal(createTerminal(join(dir, 'result.json'), { outcome: { state: 'failed' } }), false);
  const seen = [];
  const watch = (original) => (path, flags, mode) => {
    seen.push(path);
    return original(path, flags, mode);
  };
  withPatched('openSync', watch, () => writeAtomic(join(dir, 'config.json'), { a: 1 }));
  const temporary = seen.map((path) => path.slice(dir.length + 1)).find((name) => name.endsWith('.tmp'));
  assert.match(temporary, new RegExp(`^\\.config\\.json\\.${process.pid}-[0-9a-f]{8}\\.tmp$`));
  assert.deepEqual(temporariesIn(dir), []);
});

test('Reader retry: a record replaced during the read yields one retry and the new record', (t) => {
  const dir = makeTempDir(t);
  const path = join(dir, 'state.json');
  writeFileSync(path, JSON.stringify({ state: 'completed' }));
  const tornOnce = (original) => {
    let calls = 0;
    return (target, options) => {
      calls += 1;
      return calls === 1 ? '{"state": "comp' : original(target, options);
    };
  };
  const read = withPatched('readFileSync', tornOnce, () => readChecked(path, { maxBytes: 1024 }));
  assert.deepEqual(read, { status: 'valid', value: { state: 'completed' }, problem: null });
  const alwaysTorn = () => () => '{"state": "comp';
  const failed = withPatched('readFileSync', alwaysTorn, () => readChecked(path, { maxBytes: 1024 }));
  assert.deepEqual(failed, { status: 'invalid', value: null, problem: 'parse' });
});

test('the checked read refuses links, folders, oversized records and schema failures, and tells absent from invalid', { skip: !POSIX }, (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'ok.json'), JSON.stringify({ state: 'queued' }));
  symlinkSync(join(dir, 'ok.json'), join(dir, 'link.json'));
  mkdirSync(join(dir, 'folder.json'));
  writeFileSync(join(dir, 'big.json'), JSON.stringify({ pad: 'x'.repeat(2048) }));
  const limits = { maxBytes: 1024, validate: (value) => typeof value.state === 'string' };
  assert.equal(readChecked(join(dir, 'ok.json'), limits).status, 'valid');
  assert.deepEqual(readChecked(join(dir, 'missing.json'), limits), { status: 'absent', value: null, problem: null });
  assert.equal(readChecked(join(dir, 'link.json'), limits).problem, 'link');
  assert.equal(readChecked(join(dir, 'folder.json'), limits).problem, 'not_regular');
  assert.equal(readChecked(join(dir, 'big.json'), limits).problem, 'size');
  assert.equal(readChecked(join(dir, 'big.json'), { maxBytes: 4096, validate: limits.validate }).problem, 'schema');
});

test('Reader retry: a job file that stays unreadable joins the unreadable list and never reads as missing', (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'request.json'), JSON.stringify({ kind: 'review', createdAt: '2026-12-09T00:00:00.000Z' }));
  writeFileSync(join(dir, 'state.json'), '{"state": "runn');
  writeFileSync(join(dir, 'reap-attempt-2.json'), JSON.stringify({ attempt: 2 }));
  writeFileSync(join(dir, 'reap-attempt-1.json'), JSON.stringify({ attempt: 1 }));
  writeFileSync(join(dir, '.state.json.1-0000abcd.tmp'), 'partial');
  writeFileSync(join(dir, 'heartbeat'), '');
  const files = readJobFiles(dir, 'review-x-1');
  assert.deepEqual(files.unreadable, ['state.json']);
  assert.equal(files.state, undefined);
  assert.deepEqual(files.reapAttempts.map((attempt) => attempt.attempt), [1, 2]);
  assert.equal(files.createdMs, Date.parse('2026-12-09T00:00:00.000Z'));
  assert.equal(typeof files.heartbeatMs, 'number');
});

test('the folder of a consumed ticket has one creator, with its request and its terminal record', (t) => {
  const workspace = makeTempDir(t);
  const request = { kind: 'task', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
  const reap = { schemaVersion: 1, state: 'cancelled', failureClass: null, at: '2026-12-09T00:00:00.000Z', evidence: {} };
  assert.equal(createReapedJob(workspace, 'task-abc-123456', request, reap), true);
  assert.equal(createReapedJob(workspace, 'task-abc-123456', request, { ...reap, state: 'failed' }), false);
  const dir = join(workspace, 'jobs', 'task-abc-123456');
  assert.equal(JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')).jobId, 'task-abc-123456');
  assert.equal(JSON.parse(readFileSync(join(dir, 'reap.json'), 'utf8')).state, 'cancelled');
  assert.throws(() => createReapedJob(workspace, '../escape', request, reap), /cannot name a folder/);
});

test('the temporary listing finds every discipline temporary below the root without following links', { skip: !POSIX }, (t) => {
  const root = makeTempDir(t);
  const outside = makeTempDir(t);
  mkdirSync(join(root, 'workspaces', 'w', 'jobs', 'j'), { recursive: true });
  writeFileSync(join(root, 'workspaces', 'w', 'jobs', 'j', '.state.json.12-0123abcd.tmp'), '');
  writeFileSync(join(root, '.root.json.7-ffffffff.tmp'), '');
  writeFileSync(join(root, 'workspaces', '.probe-1-00000000'), '');
  writeFileSync(join(outside, '.x.json.3-00000000.tmp'), '');
  symlinkSync(outside, join(root, 'workspaces', 'linked'));
  const found = listTemporaries(root).map((entry) => entry.path.slice(root.length + 1)).sort();
  assert.deepEqual(found, ['.root.json.7-ffffffff.tmp', join('workspaces', 'w', 'jobs', 'j', '.state.json.12-0123abcd.tmp')]);
});

const CRASH_WRITER = `
import { createExclusive, writeAtomic } from '${STATE_URL}';
const [dir] = process.argv.slice(1);
const pad = 'x'.repeat(256 * 1024);
process.stdout.write('ready\\n');
for (let version = 1; ; version += 1) {
  writeAtomic(dir + '/state.json', { version, pad });
  createExclusive(dir + '/created-' + (version % 50) + '.json', { version, pad });
}
`;

test('Crash consistency: a writer killed at random points leaves the old or the whole new record, and the prune removes its temporaries after 1 h', async (t) => {
  const root = makeTempDir(t);
  const dir = join(root, 'workspaces', 'w', 'jobs', 'review-x-1');
  mkdirSync(dir, { recursive: true });
  for (const delay of [5, 20, 35, 60, 90, 130, 170, 220]) {
    const child = lowPriority(spawn(process.execPath, ['--input-type=module', '-e', CRASH_WRITER, dir], { stdio: ['ignore', 'pipe', 'ignore'] }));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    await new Promise((resolve) => setTimeout(resolve, delay));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('close', resolve));
    for (const name of readdirSync(dir).filter((entry) => !entry.startsWith('.'))) {
      const record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      assert.ok(Number.isInteger(record.version) && record.pad.length === 256 * 1024, name);
    }
  }
  const leftovers = listTemporaries(root);
  const now = Date.now();
  const fresh = prune(root, null, now, NO_SOURCES);
  assert.equal(fresh.removed.filter((removal) => removal.kind === 'temporary-file').length, 0);
  const aged = prune(root, null, now + 3_600_001, NO_SOURCES);
  assert.equal(aged.removed.filter((removal) => removal.kind === 'temporary-file').length, leftovers.length);
  assert.deepEqual(listTemporaries(root), []);
});

test('Crash consistency: a prune killed after its trash rename leaves no visible half folder', (t) => {
  const root = makeTempDir(t);
  const jobs = join(root, 'workspaces', 'w', 'jobs');
  mkdirSync(join(jobs, 'review-a-1'), { recursive: true });
  writeFileSync(join(jobs, 'review-a-1', 'result.json'), '{}');
  const trash = join(root, 'workspaces', 'w', 'trash');
  mkdirSync(join(trash, 'review-a-1-0badc0de'), { recursive: true });
  writeFileSync(join(trash, 'review-a-1-0badc0de', 'events.ndjson'), 'half');
  assert.deepEqual(readdirSync(jobs), ['review-a-1']);
  const report = prune(root, 'w', Date.now(), NO_SOURCES);
  assert.deepEqual(report.removed.map((removal) => removal.kind), ['trash-folder']);
  assert.deepEqual(readdirSync(trash), []);
  assert.ok(existsSync(join(jobs, 'review-a-1')));
});

const indexStore = (dir) => {
  const path = join(dir, 'index.json');
  return {
    load: () => {
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        return { jobs: [] };
      }
    },
    save: (state) => writeFileSync(path, JSON.stringify(state)),
  };
};

test('Codex replay: the unlocked shared index loses a job in the losing interleaving, the per-job folders lose none', (t) => {
  const base = makeTempDir(t);
  const index = indexStore(base);
  // WHY: the negative control forces the interleaving that an unlocked read-modify-write loses: A loads, B saves, A saves.
  const loadedByA = index.load();
  index.save({ jobs: [...index.load().jobs, 'job-b'] });
  index.save({ jobs: [...loadedByA.jobs, 'job-a'] });
  assert.equal(index.load().jobs.includes('job-b'), false, 'the negative control must lose job-b');

  forAll(15, 901, (random, index) => {
    const root = join(base, `replay-${index}`);
    const jobs = join(root, 'workspaces', 'w', 'jobs');
    mkdirSync(jobs, { recursive: true });
    const cancelB = () => existsSync(join(jobs, 'b')) && createExclusive(join(jobs, 'b', 'cancel.json'), { requestedAt: new Date().toISOString() });
    const steps = [
      ...['a', 'b', 'c'].flatMap((id) => [
        { id, run: () => mkdirSync(join(jobs, id)) },
        { id, run: () => createExclusive(join(jobs, id, 'request.json'), { id }) },
        { id, run: () => writeAtomic(join(jobs, id, 'state.json'), { state: 'running' }) },
        { id, run: () => createTerminal(join(jobs, id, 'result.json'), { outcome: { state: 'completed' } }) },
        { id, run: () => writeTerminal(join(jobs, id, 'state.json'), { state: 'completed' }) },
      ]),
      ...[1, 2, 3].map(() => ({ id: 'prune', run: () => assert.deepEqual(prune(root, 'w', Date.now(), NO_SOURCES).removed, []) })),
      { id: 'cancel', run: cancelB },
    ];
    // WHY: shuffle between writers while each writer keeps its own order, as concurrent processes do.
    const byWriter = Map.groupBy(steps, (step) => step.id);
    const interleaved = [];
    while ([...byWriter.values()].some((queue) => queue.length > 0)) {
      const ready = [...byWriter.values()].filter((queue) => queue.length > 0);
      interleaved.push(ready[Math.floor(random() * ready.length)].shift());
    }
    interleaved.forEach((step) => step.run());
    for (const id of ['a', 'b', 'c']) {
      const files = readJobFiles(join(jobs, id), id);
      assert.equal(files.request.id, id);
      assert.equal(files.state.state, 'completed');
      assert.deepEqual(files.unreadable, []);
    }
  });
});

test('Codex replay: a reader during a replace sees the old or the new record, and a prune during a launch keeps the open job', (t) => {
  const root = makeTempDir(t);
  const jobs = join(root, 'workspaces', 'w', 'jobs');
  mkdirSync(join(jobs, 'review-a-1'), { recursive: true });
  writeAtomic(join(jobs, 'review-a-1', 'state.json'), { state: 'queued' });
  const midReplace = (original) => (from, to) => {
    const seen = readChecked(to, { maxBytes: 1024 });
    assert.equal(seen.status, 'valid');
    assert.equal(seen.value.state, 'queued');
    return original(from, to);
  };
  withPatched('renameSync', midReplace, () => writeAtomic(join(jobs, 'review-a-1', 'state.json'), { state: 'running' }));
  mkdirSync(join(jobs, 'review-b-2'));
  const old = Date.now() - 40 * 24 * 3_600_000;
  utimesSync(join(jobs, 'review-b-2'), old / 1000, old / 1000);
  const report = prune(root, 'w', Date.now(), NO_SOURCES);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(readdirSync(jobs).sort(), ['review-a-1', 'review-b-2']);
});
