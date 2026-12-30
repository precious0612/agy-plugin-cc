// SPDX-License-Identifier: Apache-2.0
/** @file Checks that hooks, commands and workers use only the data folder of their own plugin instance: missing, foreign, relative, unexpanded, linked, spaced and non-ASCII folders, and two instances on one project. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { internalErrorDecision, renderOutput } from '../plugins/agy/scripts/lib/gate-policy.mjs';
import { prune } from '../plugins/agy/scripts/lib/state-prune.mjs';
import { openRoot } from '../plugins/agy/scripts/lib/state.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { resultRecord, writeJob } from './fixtures/state/G-view-fixtures.mjs';
import { PLUGIN_ROOT, fakeAgyEnv, makeTempDir, parseNdjson, runNode } from './helpers.mjs';
import { COMPANION, jobDirs, makeRuntime, readJson, settleJobs } from './runtime-fixture.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const POSIX = process.platform !== 'win32';
const FOCUS = 'Check how the program documents --state-root /elsewhere';
const HOOKS = Object.freeze({
  SessionStart: join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs'),
  SessionEnd: join(PLUGIN_ROOT, 'scripts', 'session-lifecycle-hook.mjs'),
  Stop: join(PLUGIN_ROOT, 'scripts', 'stop-review-gate-hook.mjs'),
});

const tree = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : []);

const contents = (dir) => readdirSync(dir).sort().map((name) => {
  const path = join(dir, name);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)];
  if (stat.isDirectory()) return [name, 'directory', contents(path)];
  return [name, 'file', readFileSync(path)];
});

const fixture = (t) => {
  const base = makeTempDir(t);
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const data = join(base, 'data', 'agy-inline');
  for (const dir of [repo, home, data]) mkdirSync(dir, { recursive: true });
  return { base, repo, data, stateRoot: join(data, 'state'), env: fakeAgyEnv({ extra: { HOME: home, USERPROFILE: home, AGYCC_DELEGATED: '' } }) };
};

const ACTIONS = {
  setup: ['--args', '--max-parallel 2'],
  review: ['--args', '--background'],
  'adversarial-review': ['--args', 'Check the retry loop'],
  task: ['--ticket', 'task-a-000001'],
  'task-resume-candidate': [],
  'task-ticket': ['--args-file', 'agy-args-x.txt'],
  transfer: [],
  status: [],
  result: [],
  cancel: [],
};

const hook = (runtime, event, data) =>
  runNode(HOOKS[event], [event], {
    env: { ...runtime.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_DATA: data },
    input: JSON.stringify({ session_id: SESSION, transcript_path: join(runtime.base, 't.jsonl'), cwd: runtime.repo, source: 'startup', reason: 'logout' }),
    cwd: runtime.repo,
  });

test('a hook that gets the data folder of another plugin writes nothing there, and SessionStart says so', (t) => {
  const runtime = makeRuntime(t);
  const foreign = join(runtime.base, 'data', 'other-plugin');
  mkdirSync(join(foreign, 'state', 'workspaces', 'w-0000000000000000'), { recursive: true });
  writeFileSync(join(foreign, 'state', 'workspaces', 'w-0000000000000000', 'gate.json'), '{}');
  const before = tree(foreign);
  for (const event of Object.keys(HOOKS)) {
    const run = hook(runtime, event, foreign);
    assert.equal(run.status, 0, `${event}: ${run.stderr}`);
    if (event === 'SessionStart') assert.match(JSON.parse(run.stdout).systemMessage, /does not belong to this plugin, so the hook wrote nothing/);
    assert.deepEqual(tree(foreign), before, event);
  }
});

test('a relative or an unexpanded data folder makes no hook write', (t) => {
  const runtime = makeRuntime(t);
  for (const data of ['data/agy-inline', '${CLAUDE_PLUGIN_DATA}', join(runtime.base, '${CLAUDE_PLUGIN_DATA}', 'agy-inline')]) {
    const before = tree(runtime.base);
    for (const event of Object.keys(HOOKS)) assert.equal(hook(runtime, event, data).status, 0, `${event} ${data}`);
    assert.deepEqual(tree(runtime.base), before, data);
  }
});

test('every public action refuses invalid state roots before creating, changing or removing files', (t) => {
  const runtime = fixture(t);
  const foreign = join(runtime.base, 'data', 'other-plugin');
  mkdirSync(foreign);
  const roots = [undefined, 'agy-inline/state', '${CLAUDE_PLUGIN_DATA}/state', join(foreign, 'state'), join(runtime.data, 'elsewhere')];
  if (POSIX) {
    const existing = join(runtime.base, 'target');
    mkdirSync(join(existing, 'state'), { recursive: true });
    const absent = join(runtime.base, 'absent');
    for (const [name, target] of [['existing', existing], ['absent', absent]]) {
      const linkedData = join(runtime.base, 'data', `agy-data-${name}`);
      const linkedState = join(runtime.base, 'data', `agy-state-${name}`, 'state');
      mkdirSync(dirname(linkedState));
      symlinkSync(target, linkedData, 'junction');
      symlinkSync(join(target, 'state'), linkedState, 'junction');
      roots.push(join(linkedData, 'state'), linkedState, `${linkedState}/`);
    }
  }
  const env = { ...runtime.env, CLAUDE_PLUGIN_DATA: foreign, PLUGIN_DATA: foreign };
  const call = (args) => runNode(COMPANION, args, { cwd: runtime.repo, env });
  const before = contents(runtime.base);
  for (const root of roots) {
    const option = root === undefined ? [] : ['--state-root', root];
    for (const [action, args] of Object.entries(ACTIONS)) {
      const run = call([action, ...option, '--session', SESSION, ...args, '--json']);
      assert.equal(run.status, 1, `${action} ${root}: ${run.stdout}${run.stderr}`);
      assert.equal(JSON.parse(run.stdout).error.type, 'invalid_state_root', `${action} ${root}`);
      assert.deepEqual(contents(runtime.base), before, `${action} ${root}`);
    }
    for (const action of ['status', 'result']) {
      const run = call([action, '--inject', ...option, '--session', SESSION]);
      assert.deepEqual([run.status, run.stderr], [0, '']);
      assert.match(run.stdout, /^invalid_state_root: /, `${action} ${root}`);
    }
    const argsFile = join(runtime.base, 'agy-args-x.txt');
    const ticket = call(['task-ticket', ...option, '--args-file', argsFile, '--session', SESSION]);
    assert.match(ticket.stderr, /^invalid_state_root: /, `task-ticket ${root}`);
    const worker = call(['worker', ...option, '--job', 'review-a-000001']);
    assert.equal(worker.status, 1, worker.stderr);
    assert.match(worker.stderr, root === undefined ? /^usage_error: / : /^invalid_state_root: /, `worker ${root}`);
    const reaper = call(['reap', ...option, '--workspace', 'repo-0123456789abcdef']);
    assert.equal(reaper.status, 1, reaper.stderr);
    assert.match(reaper.stderr, root === undefined ? /^usage_error: / : /^invalid_state_root: /, `reap ${root}`);
    assert.deepEqual(contents(runtime.base), before, String(root));
  }
  const valid = call(['status', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '']);
  assert.match(valid.stdout, /^# Status$/m);
  assert.deepEqual(contents(runtime.base), before);
});

test('SessionStart reports refused paths and Stop stands down when the enabled gate is behind a refused path', (t) => {
  const runtime = fixture(t);
  const foreign = join(runtime.base, 'data', 'other-plugin');
  const markGate = (root) => {
    assert.ok(openRoot(root, { create: true }).ok);
    const workspace = join(root, 'workspaces', workspaceKey(runtime.repo).key);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'gate.json'), '{}');
  };
  markGate(join(foreign, 'state'));
  const startRefusals = ['data/agy-inline', '${CLAUDE_PLUGIN_DATA}', foreign];
  const stopRefusals = [foreign];
  if (POSIX) {
    const target = runtime.data;
    markGate(runtime.stateRoot);
    for (const [name, data] of [['existing', target], ['absent', join(runtime.base, 'absent')]]) {
      const linkedData = join(runtime.base, 'data', `agy-data-${name}`);
      const linkedStateData = join(runtime.base, 'data', `agy-state-${name}`);
      mkdirSync(linkedStateData);
      symlinkSync(data, linkedData, 'junction');
      symlinkSync(join(data, 'state'), join(linkedStateData, 'state'), 'junction');
      startRefusals.push(linkedData, linkedStateData);
      if (name === 'existing') stopRefusals.push(linkedData, linkedStateData);
    }
  }
  const before = contents(runtime.base);
  for (const data of startRefusals) {
    const start = hook(runtime, 'SessionStart', data);
    assert.equal(start.status, 0, start.stderr);
    assert.match(JSON.parse(start.stdout).systemMessage, /does not belong to this plugin, so the hook wrote nothing/);
    assert.deepEqual(contents(runtime.base), before, data);
  }
  const missing = hook(runtime, 'SessionStart', '');
  assert.deepEqual([missing.status, missing.stdout, missing.stderr], [0, '{}\n', '']);
  for (const data of stopRefusals) {
    const stop = hook(runtime, 'Stop', data);
    assert.deepEqual([stop.status, stop.stdout, stop.stderr], [0, renderOutput(internalErrorDecision('state_root')), ''], data);
    assert.deepEqual(contents(runtime.base), before, data);
  }
});

test('a cached companion accepts only the data parent of the same plugins folder', { skip: !POSIX }, (t) => {
  const runtime = fixture(t);
  const cached = (plugins) => join(plugins, 'cache', 'market', 'agy', '0.1.7');
  const companionOf = (plugin) => join(plugin, 'scripts', 'agy-companion.mjs');
  const state = (parent) => join(parent, 'agy-market', 'state');
  const plugins = join(runtime.base, 'config', 'plugins');
  const dataParent = join(plugins, 'data');
  const link = join(runtime.base, 'config link');
  const otherPlugins = join(runtime.base, 'other', 'plugins');
  const seed = join(runtime.base, 'seed');
  for (const parent of [plugins, seed]) {
    mkdirSync(dirname(cached(parent)), { recursive: true });
    cpSync(PLUGIN_ROOT, cached(parent), { recursive: true });
  }
  symlinkSync(dirname(plugins), link, 'junction');
  const check = (script, root, ok) => {
    const before = contents(runtime.base);
    const run = runNode(script, ['status', '--state-root', root, '--session', SESSION, '--json'], { cwd: runtime.repo, env: runtime.env });
    assert.equal(run.status, ok ? 0 : 1, `${root}: ${run.stdout}${run.stderr}`);
    const reply = JSON.parse(run.stdout);
    if (!ok) assert.equal(reply.error.type, 'invalid_state_root', root);
    assert.deepEqual(contents(runtime.base), before, root);
  };
  const companion = companionOf(cached(plugins));
  check(companion, state(dataParent), true);
  mkdirSync(dataParent);
  check(companion, state(dataParent), true);
  assert.ok(openRoot(state(dataParent), { create: true }).ok);
  check(companion, state(dataParent), true);
  const linkedPlugins = join(link, 'plugins');
  check(companionOf(cached(linkedPlugins)), state(join(linkedPlugins, 'data')), true);
  const foreign = state(join(otherPlugins, 'data'));
  check(companion, foreign, false);
  assert.ok(openRoot(foreign, { create: true }).ok);
  check(companion, foreign, false);
  const cacheLink = join(otherPlugins, 'linked-cache');
  symlinkSync(join(plugins, 'cache'), cacheLink, 'junction');
  check(companion, `${cacheLink}/../data/agy-market/state`, false);
  check(companion, state(join(dataParent, 'deeper')), false);
  check(companionOf(cached(seed)), foreign, true);
  check(companionOf(cached(seed)), join(dataParent, 'agy-other', 'state'), false);
});

test('two instances with spaces and non-ASCII names work on one project and never see the jobs of each other', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07' });
  const base = makeTempDir(t);
  const roots = ['agy-märkt eins', 'agy-市场 二'].map((name) => join(base, 'daten ordner', name, 'state'));
  for (const root of roots) mkdirSync(join(root, '..'), { recursive: true });
  const call = (root, subcommand, args) => runNode(COMPANION, [subcommand, '--state-root', root, '--session', SESSION, '--args', args, '--json'], { cwd: runtime.repo, env: { ...runtime.env, CLAUDE_PLUGIN_DATA: join(roots[1], '..') } });
  const reviewed = call(roots[0], 'review', '--wait');
  assert.equal(reviewed.status, 0, reviewed.stderr + reviewed.stdout);
  const [dir] = jobDirs(roots[0]);
  const id = dir.split('/').at(-1);
  assert.ok(dir.includes(workspaceKey(runtime.repo).key));
  assert.equal(JSON.parse(call(roots[0], 'result', id).stdout).job.id, id);
  assert.deepEqual(jobDirs(roots[1]), []);
  assert.equal(call(roots[1], 'result', id).status, 1);
  assert.equal(call(roots[1], 'cancel', id).status, 1);
  assert.equal(JSON.parse(call(roots[0], 'result', id).stdout).job.id, id, 'the other instance touched nothing');
  assert.ok(await settleJobs(roots[0]));
});

test('each data folder on a shared repository can see only its own saved jobs', (t) => {
  const runtime = fixture(t);
  const roots = [runtime.stateRoot, join(runtime.base, 'data', 'agy-second', 'state')];
  const ids = ['review-first-000001', 'review-second-000002'];
  const workspace = workspaceKey(runtime.repo);
  for (const [index, stateRoot] of roots.entries()) {
    assert.ok(openRoot(stateRoot, { create: true }).ok);
    const jobsDir = join(stateRoot, 'workspaces', workspace.key, 'jobs');
    mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    const id = ids[index];
    writeJob({ jobsDir, workspace }, { id, kind: 'review', sessionId: SESSION, createdMs: Date.now(), result: resultRecord(id, 'review'), state: { state: 'completed', worker: null } });
  }
  for (const [index, root] of roots.entries()) {
    const foreign = dirname(roots[1 - index]);
    const call = (action, args = []) => runNode(COMPANION, [action, '--state-root', root, '--session', SESSION, '--json', ...args], {
      cwd: runtime.repo,
      env: { ...runtime.env, CLAUDE_PLUGIN_DATA: foreign, PLUGIN_DATA: foreign },
    });
    const status = call('status');
    assert.equal(status.status, 0, status.stderr + status.stdout);
    assert.ok(status.stdout.includes(ids[index]));
    assert.ok(!status.stdout.includes(ids[1 - index]));
    assert.equal(JSON.parse(call('result').stdout).job.id, ids[index]);
    assert.equal(call('result', ['--args', ids[1 - index]]).status, 1);
    assert.equal(call('cancel', ['--args', ids[1 - index]]).status, 1);
  }
});

test('direct invocations and prune leave the old launcher folder bytes untouched', (t) => {
  const runtime = fixture(t);
  execFileSync('git', ['init', '-q', runtime.repo], { env: runtime.env });
  writeFileSync(join(runtime.repo, 'notes.txt'), 'one change\n');
  const legacy = join(runtime.data, 'launcher');
  const roots = join(legacy, 'roots');
  mkdirSync(roots, { recursive: true });
  writeFileSync(join(legacy, 'agy-launcher.mjs'), '// older plugin launcher\n');
  writeFileSync(join(roots, '0000000000000000.json'), JSON.stringify({ root: join(runtime.base, 'removed-version') }));
  const before = contents(legacy);
  const start = hook(runtime, 'SessionStart', runtime.data);
  assert.deepEqual([start.status, start.stdout, start.stderr], [0, '', '']);
  assert.deepEqual(contents(legacy), before);

  const hadNoInput = join(runtime.base, 'data', 'agy-foreign');
  mkdirSync(hadNoInput);
  const env = { ...runtime.env, CLAUDE_PLUGIN_DATA: hadNoInput, PLUGIN_DATA: hadNoInput };
  const stdout = (action, args) => runNode(COMPANION, [action, '--state-root', runtime.stateRoot, '--session', SESSION, ...args, '--json'], { cwd: runtime.repo, env });
  for (const [action, args] of Object.entries(ACTIONS)) {
    const run = stdout(action, ['review', 'adversarial-review'].includes(action) ? ['--estimate'] : args);
    const response = JSON.parse(run.stdout);
    assert.equal(run.status, response.ok ? 0 : 1, action);
    assert.notEqual(response.error?.type, 'invalid_state_root', action);
    assert.notEqual(response.error?.type, 'internal_error', action);
    assert.deepEqual(contents(legacy), before, action);
    assert.deepEqual(contents(hadNoInput), [], action);
  }
  const trash = join(runtime.stateRoot, 'trash', 'expired');
  mkdirSync(trash, { recursive: true });
  writeFileSync(join(trash, 'old.txt'), 'discarded\n');
  assert.ok(prune(runtime.stateRoot, null, Date.now()).removed.some((entry) => entry.path === trash));
  assert.deepEqual(contents(legacy), before);
});

test('the review estimate accepts state-root words as focus text from either argument source', (t) => {
  const runtime = fixture(t);
  execFileSync('git', ['init', '-q', runtime.repo], { env: runtime.env });
  writeFileSync(join(runtime.repo, 'notes.txt'), 'one change\n');
  assert.ok(openRoot(runtime.stateRoot, { create: true }).ok);
  const inbox = join(runtime.stateRoot, 'inbox');
  mkdirSync(inbox, { mode: 0o700 });
  const file = join(inbox, 'agy-args-state.txt');
  writeFileSync(file, FOCUS, { mode: 0o600 });
  const foreign = join(runtime.base, 'data', 'other-plugin');
  const env = { ...runtime.env, CLAUDE_PLUGIN_DATA: foreign, PLUGIN_DATA: foreign };
  const before = contents(runtime.base);
  for (const source of [['--args-file', file], ['--args', FOCUS]]) {
    const run = runNode(COMPANION, ['adversarial-review', '--estimate', '--state-root', runtime.stateRoot, '--session', SESSION, ...source], { cwd: runtime.repo, env });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Review Estimate/);
    assert.deepEqual(contents(runtime.base), before);
  }
});

test('the request text from either argument source reaches fake agy without the host data variables', { skip: !POSIX }, async (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_MODE: 'P-env-path' } });
  const foreign = join(runtime.base, 'data', 'agy-foreign');
  mkdirSync(foreign);
  assert.ok(openRoot(runtime.stateRoot, { create: true }).ok);
  const inbox = join(runtime.stateRoot, 'inbox');
  mkdirSync(inbox, { mode: 0o700 });
  const file = join(inbox, 'agy-args-state.txt');
  writeFileSync(file, FOCUS, { mode: 0o600 });
  const env = { ...runtime.env, CLAUDE_PLUGIN_DATA: foreign, PLUGIN_DATA: foreign };
  for (const source of [['--args-file', file], ['--args', FOCUS]]) {
    const run = runNode(COMPANION, ['adversarial-review', '--state-root', runtime.stateRoot, '--session', SESSION, ...source, '--wait', '--json'], { cwd: runtime.repo, env });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const response = JSON.parse(run.stdout);
    assert.equal(response.job.state, 'completed', run.stdout);
  }
  assert.equal(existsSync(file), false);
  const jobs = jobDirs(runtime.stateRoot);
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    const record = readJson(join(job, 'request.json'));
    assert.equal(record.rawArguments, FOCUS);
    assert.equal(record.focusText, FOCUS);
  }
  const calls = parseNdjson(readFileSync(join(runtime.record, 'calls.ndjson'), 'utf8'));
  const prompts = calls.filter(({ kind }) => kind === 'stream');
  assert.equal(prompts.length, 2);
  for (const { stdin } of prompts) assert.ok(parseNdjson(stdin)[0].message.content.includes(`User focus: ${FOCUS}`));
  const children = calls.filter(({ kind }) => kind === 'env');
  assert.ok(children.length >= prompts.length);
  for (const { hostData } of children) assert.deepEqual(hostData, []);
  assert.deepEqual(contents(foreign), []);
  assert.ok(await settleJobs(runtime.stateRoot));
});
