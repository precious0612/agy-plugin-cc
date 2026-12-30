// SPDX-License-Identifier: Apache-2.0
/** @file Runs review jobs through the worker preflight against the fake agy: refusals start no agy process, one read feeds both records, and inheritance is the default. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runPreflight } from '../plugins/agy/scripts/lib/preflight.mjs';
import { REPO_ROOT, fakeAgyEnv, parseNdjson } from './helpers.mjs';
import { alive, jobDirs, makeRuntime, readJson, runCompanion, waitFor } from './runtime-fixture.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const SETTINGS = '.gemini/antigravity-cli/settings.json';
const ISOLATION_FLAGS = ['--include-default-customizations', '--agent', '--gemini-dir', '--app-data-dir'];

for (const [location, folder, reason, loops = [], version = '1.5.32', saved = { toolPermission: 'proceed-in-sandbox' }] of [
  ['linked HOME/.cache', 'store', 'location_cache'],
  ['HOME/Library/Caches', 'Library/Caches', 'location_cache'],
  ['missing Caches below linked HOME/Library', 'linked-library', 'location_cache'],
  ['the home folder as the workspace', null, 'location_cache'],
  ['custom TMPDIR', 'scratch', 'location_temp'],
  ['missing TMPDIR', 'work', null],
  ['looping temporary and cache folders', 'outside', 'location_unresolved', ['scratch', '.cache', 'Library/Caches']],
  ['a looping cache folder', 'outside', 'location_unresolved', ['.cache']],
  ['a looping cache folder on an older agy', 'outside', 'version', ['.cache'], '1.5.31'],
  ['no saved Tool Permission', 'work', 'saved_mode', [], '1.5.32', {}],
  ['a saved always-proceed', 'work', 'saved_mode', [], '1.5.32', { toolPermission: 'always-proceed' }],
]) {
  test(`preflight decides the command mode with ${location}`, async (t) => {
    // WHY: a workspace in the system temporary folder would mask the cache and sandbox decisions.
    const root = mkdtempSync(join(REPO_ROOT, 'tests', '.preflight-home-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const cwd = folder === null ? home : join(home, folder, 'repo');
    mkdirSync(cwd, { recursive: true });
    if (folder === null) mkdirSync(join(home, '.cache'));
    if (folder === 'store') symlinkSync(join(home, folder), join(home, '.cache'));
    if (folder === 'linked-library') symlinkSync(cwd, join(home, 'Library'));
    const previous = process.env.TMPDIR;
    t.after(() => {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    });
    process.env.TMPDIR = join(folder === null ? root : home, 'scratch');
    if (!loops.includes('scratch') && reason !== null) mkdirSync(process.env.TMPDIR, { recursive: true });
    for (const loop of loops) {
      const path = join(home, loop);
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(path, path);
    }
    write(join(home, SETTINGS), saved);
    const env = fakeAgyEnv({ version, extra: { HOME: home, USERPROFILE: home } });
    const spec = { kind: 'review', permissionProfile: 'review-read-only', cwd };
    const checked = await runPreflight({ dir: home, request: { workspaceRoot: cwd } }, spec, env, 'darwin');
    assert.ifError(checked.error);
    assert.equal(checked.commandMode, reason ? 'denied' : 'sandboxed');
    assert.equal(checked.commandModeReason, reason);
  });
}

const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
};

const runtimeWith = (t, settings, extra = {}) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { GEMINI_API_KEY: '', AGY_ADC_AUTH: '', ...extra } });
  if (settings !== undefined) write(join(runtime.home, SETTINGS), settings);
  return runtime;
};

const review = (runtime) => runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);

const onlyJob = (runtime) => {
  const dirs = jobDirs(runtime.stateRoot);
  assert.equal(dirs.length, 1);
  return dirs[0];
};

const calls = (runtime) => (existsSync(join(runtime.record, 'calls.ndjson')) ? parseNdjson(readFileSync(join(runtime.record, 'calls.ndjson'), 'utf8')) : []);

const settled = async (dir) => {
  const launch = readJson(join(dir, 'launch.json'));
  assert.ok(await waitFor(() => !alive(launch.workerPid), 5000), 'the worker has exited');
};

const refusedReview = async (t, settings, extra) => {
  const runtime = runtimeWith(t, settings, extra);
  const run = review(runtime);
  assert.equal(run.status, 0, run.stderr);
  const dir = onlyJob(runtime);
  await settled(dir);
  assert.deepEqual(calls(runtime), [], 'no agy process started, the version probe included');
  assert.equal(existsSync(join(dir, 'prompt.ndjson')), false);
  assert.equal(existsSync(join(dir, 'profile.json')), false);
  return { runtime, dir, result: readJson(join(dir, 'result.json')), inherited: readJson(join(dir, 'inherited.json')) };
};

test('IT4 check Preflight conflicts: K1, K2, K3 start 0 agy processes; a missing file runs', async (t) => {
  const strict = await refusedReview(t, { toolPermission: 'strict' });
  assert.deepEqual([strict.result.outcome.state, strict.result.outcome.failureClass, strict.result.slot], ['failed', 'inherited_config_conflict', '1c:K1-K3']);
  assert.deepEqual([strict.result.outcome.part.id, strict.result.outcome.part.part, strict.result.outcome.part.value], ['K1', 'toolPermission', 'strict']);
  assert.equal(strict.inherited.settings.toolPermission, 'strict', 'the record names the refused part');
  assert.equal(readJson(join(strict.dir, 'state.json')).state, 'failed');

  const unparsable = await refusedReview(t, '{ broken');
  assert.deepEqual([unparsable.result.outcome.failureClass, unparsable.result.outcome.part.id], ['inherited_config_conflict', 'K3']);
  assert.equal(unparsable.inherited.readErrors[0].reason, 'unparsable');

  const large = await refusedReview(t, `{"model": "${'x'.repeat(1024 * 1024)}"}`);
  assert.deepEqual([large.result.outcome.part.id, large.inherited.readErrors[0].reason], ['K3', 'above cap']);

  const missing = runtimeWith(t, undefined);
  assert.equal(review(missing).status, 0);
  const dir = onlyJob(missing);
  assert.equal(readJson(join(dir, 'result.json')).outcome.state, 'completed', 'a missing file runs with the fixed rules');
  assert.equal(readJson(join(dir, 'inherited.json')).settings.present, false);
  await settled(dir);
});

test('K2 review: modelProvider gemini without GEMINI_API_KEY ends auth_required before any agy process', async (t) => {
  const refused = await refusedReview(t, { modelProvider: 'gemini', toolPermission: 'strict' });
  assert.deepEqual([refused.result.outcome.failureClass, refused.result.outcome.part.id, refused.result.outcome.part.missingKey], ['auth_required', 'K2', 'GEMINI_API_KEY']);
  assert.ok(refused.result.notices.some((notice) => notice.id === 'inherited_config_conflict' && notice.params.conflict === 'K1'), 'K1 stays a notice');
  assert.equal(refused.inherited.environment.geminiApiKey, false);

  const keyed = runtimeWith(t, { modelProvider: 'gemini' }, { GEMINI_API_KEY: 'test-key-value' });
  assert.equal(review(keyed).status, 0);
  const dir = onlyJob(keyed);
  assert.equal(readJson(join(dir, 'result.json')).outcome.state, 'completed');
  const inherited = readFileSync(join(dir, 'inherited.json'), 'utf8');
  assert.equal(JSON.parse(inherited).environment.geminiApiKey, true);
  assert.ok(!inherited.includes('test-key-value'), 'the record holds the presence of the key, never its value');
  await settled(dir);
});

test('IT4 check One read: profile.json and inherited.json show the values of the read before spawn', async (t) => {
  const runtime = runtimeWith(t, { toolPermission: 'request-review', permissions: { deny: ['read_file(/etc/shadow)', 'command(curl)'], ask: ['read_file(*)'] } });
  assert.equal(review(runtime).status, 0);
  const dir = onlyJob(runtime);
  const profile = readJson(join(dir, 'profile.json'));
  const inherited = readJson(join(dir, 'inherited.json'));
  assert.deepEqual(profile.permissions.deny.slice(-3), ['read_file(/etc/shadow)', 'command(curl)', 'read_file(*)'], 'the overlay appends the user deny rules of the read');
  assert.equal(inherited.settings.permissions.deny.count, 2);
  assert.deepEqual(inherited.settings.permissions.deny.kinds, { read_file: 1, command: 1 });
  assert.equal(inherited.readScope, 'review');
  assert.match(inherited.digest, /^[0-9a-f]{64}$/);
  assert.equal(readJson(join(dir, 'result.json')).outcome.state, 'completed');
  await settled(dir);
});

test('IT4 check Inheritance by default: no isolation flag in argv; the HOME passes unchanged', async (t) => {
  const runtime = runtimeWith(t, { toolPermission: 'request-review' }, { FAKE_AGY_MODE: 'C-record-home' });
  write(join(runtime.home, '.gemini/config/hooks.json'), { gate: { PreInvocation: [{ command: 'true' }] } });
  const homeBefore = readdirSync(runtime.home, { recursive: true }).map(String).sort();
  const repoBefore = readdirSync(runtime.repo).sort();
  assert.equal(review(runtime).status, 0);
  const dir = onlyJob(runtime);
  const recorded = calls(runtime);
  const homes = recorded.filter((call) => call.kind === 'home');
  assert.ok(homes.length >= 2, 'the version probe and the run both record their HOME');
  assert.ok(homes.every((call) => call.home === runtime.home));
  for (const call of recorded.filter((entry) => entry.argv)) for (const flag of ISOLATION_FLAGS) assert.ok(!call.argv.includes(flag), flag);
  assert.deepEqual(readdirSync(runtime.home, { recursive: true }).map(String).sort(), homeBefore, 'no agent file or manifest appears in HOME');
  assert.deepEqual(readdirSync(runtime.repo).sort(), repoBefore, 'no agent file or manifest appears in the workspace');
  const hooks = readJson(join(dir, 'inherited.json')).parts.find((part) => part.part === 'hooks');
  assert.deepEqual([hooks.scope, hooks.counts.PreInvocation], ['user', 1]);
  await settled(dir);
});

test('IT4 check No saved rule: fixture HOME configuration files keep bytes and modification times', async (t) => {
  const runtime = runtimeWith(t, { toolPermission: 'request-review', trustedWorkspaces: [], permissions: { allow: ['command(git status)'] } });
  write(join(runtime.home, '.gemini/config/config.json'), { permissions: { allow: ['read_file(/tmp)'] } });
  write(join(runtime.home, '.gemini/config/hooks.json'), { gate: { Stop: [{ command: 'true' }] } });
  write(join(runtime.home, '.gemini/config/mcp_config.json'), { mcpServers: { local: { command: 'local-mcp' } } });
  const files = [SETTINGS, '.gemini/config/config.json', '.gemini/config/hooks.json', '.gemini/config/mcp_config.json'].map((name) => join(runtime.home, name));
  const before = files.map((path) => [readFileSync(path, 'utf8'), statSync(path).mtimeMs]);
  assert.equal(review(runtime).status, 0);
  await settled(onlyJob(runtime));
  assert.deepEqual(files.map((path) => [readFileSync(path, 'utf8'), statSync(path).mtimeMs]), before);
});
