// SPDX-License-Identifier: Apache-2.0
/** @file Checks the review estimate through the companion: the counts, the recommendation, the load disclosure and the flag rules. */

import assert from 'node:assert/strict';
import childProcess, { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { text as disclosureText } from '../plugins/agy/scripts/lib/disclosure.mjs';
import { run as review } from '../plugins/agy/scripts/lib/handlers/review.mjs';
import { workspaceKey } from '../plugins/agy/scripts/lib/workspace.mjs';
import { captureRun } from './fixtures/state/G-view-fixtures.mjs';
import { COMPANION, jobDirs, makeRuntime, readJson, runCompanion, settleJobs } from './runtime-fixture.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const COMMITTER = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture' };

const git = (runtime, ...args) => {
  const run = spawnSync('git', args, { cwd: runtime.repo, encoding: 'utf8', env: { ...process.env, HOME: runtime.home, ...COMMITTER } });
  assert.equal(run.status, 0, run.stderr);
};

const write = (runtime, path, content) => {
  mkdirSync(join(runtime.repo, path, '..'), { recursive: true });
  writeFileSync(join(runtime.repo, path), content);
};

const committed = (t) => {
  const runtime = makeRuntime(t, { fixture: '1.5.20/review-schema-sp07', extra: { FAKE_AGY_MODE: 'R-probe' } });
  git(runtime, 'checkout', '-q', '-b', 'feature/secret-branch-name');
  for (const name of ['a.txt', 'b.txt', 'c.txt']) write(runtime, name, 'base\n');
  git(runtime, 'add', '-A');
  git(runtime, 'commit', '-q', '-m', 'base');
  return runtime;
};

const call = (runtime, raw, ...outer) => runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', raw, ...outer]);

test('IT2 check Estimate and question: 0, 1, 2 and 3 changed files print nothing to review, wait, wait and background', (t) => {
  const runtime = committed(t);
  const outputs = [];
  outputs.push(call(runtime, '--scope working-tree', '--estimate'));
  write(runtime, 'a.txt', 'one\n');
  outputs.push(call(runtime, '--scope working-tree', '--estimate'));
  write(runtime, 'b.txt', 'two\n');
  outputs.push(call(runtime, '--scope working-tree', '--estimate'));
  write(runtime, 'secret-path.txt', 'three\n');
  outputs.push(call(runtime, '--scope working-tree', '--estimate'));
  assert.ok(outputs.every((run) => run.status === 0), outputs.map((run) => run.stderr).join('\n'));
  assert.match(outputs[0].stdout, /Nothing to review/);
  assert.match(outputs[1].stdout, /Recommendation: Wait for results/);
  assert.match(outputs[2].stdout, /Recommendation: Wait for results/);
  assert.match(outputs[3].stdout, /Files: 3 changed \(0 staged, 2 unstaged, 1 untracked\)/);
  assert.match(outputs[3].stdout, /Recommendation: Run in background/);
  for (const run of outputs) assert.doesNotMatch(run.stdout, /secret-path|secret-branch-name|one|two|three/, 'no path, ref name or file content');
  assert.deepEqual(jobDirs(runtime.stateRoot), [], 'the estimate launches nothing');
});

test('IT2 check Estimate and question: 2 files above 256 KiB of diff recommend the background', (t) => {
  const runtime = committed(t);
  write(runtime, 'a.txt', `${'x'.repeat(200)}\n`.repeat(1400));
  write(runtime, 'b.txt', 'small\n');
  const run = call(runtime, '--scope working-tree', '--estimate');
  assert.match(run.stdout, /Input mode: context files/);
  assert.match(run.stdout, /Recommendation: Run in background/);
});

test('the estimate counts the repository customization files by name', (t) => {
  const runtime = committed(t);
  for (const path of ['.agents/hooks.json', 'pkg/.agents/hooks.json', '.agents/mcp_config.json', '.agents/plugins.json', '.agents/plugins/p1/plugin.md', '.agents/plugins/p1/x.json', '.agents/plugins/p2/plugin.md', '.agents/agents/reviewer.md', '.agent/agents/legacy.md']) {
    write(runtime, path, '{}\n');
  }
  const run = call(runtime, '--scope working-tree', '--estimate');
  assert.match(run.stdout, /2 hooks\.json files, 1 MCP configuration files, 1 plugin manifests, 2 plugin folders and 2 agent files/);
  const json = JSON.parse(call(runtime, '--scope working-tree', '--estimate', '--json').stdout);
  assert.deepEqual(json.estimate.loadDisclosure, { hooksFiles: 2, mcpConfigFiles: 1, pluginManifests: 1, pluginFolders: 2, agentFiles: 2 });
});

test('flag rules: focus text, a doubled mode flag, both mode flags, an unknown scope and a dash base end with usage_error', (t) => {
  const runtime = committed(t);
  const focus = call(runtime, '--wait check the auth path');
  assert.equal(focus.status, 1);
  assert.match(focus.stderr, /^usage_error: .*\/agy:adversarial-review/);
  assert.match(call(runtime, '--wait', '--wait').stderr, /--wait is given twice/);
  assert.match(call(runtime, '--wait --background').stderr, /not both/);
  assert.match(call(runtime, '--scope staged').stderr, /^usage_error: --scope accepts auto, working-tree, branch/);
  assert.match(call(runtime, '--base -x').stderr, /^usage_error: /);
  assert.match(call(runtime, '--effort high').stderr, /^usage_error: Unknown option: --effort/);
  assert.deepEqual(jobDirs(runtime.stateRoot), []);
});

test('with --wait an empty target runs, and the launch output starts with the load disclosure', async (t) => {
  const runtime = committed(t);
  const run = call(runtime, '--wait --scope working-tree');
  assert.equal(run.status, 0, run.stderr);
  // WHY: the first launch of a new state root prints the first-run notice once, outside every block, before the load disclosure.
  assert.match(run.stdout, /^agy plugin: every job sends code and text to the Google Antigravity service\.\n[\s\S]*?\n\nEvery customization of this repository loads in the review: 0 hooks\.json files/);
  const [dir] = jobDirs(runtime.stateRoot);
  const request = readJson(join(dir, 'request.json'));
  assert.deepEqual([request.target.kind, request.target.empty, request.variant], ['working-tree', true, 'review']);
  assert.deepEqual(request.customizationProfile, { user: 'inherit', repo: 'inherit' });
  assert.ok(readJson(join(dir, 'review-manifest.json')).loadDisclosure);
  const background = call(runtime, '--scope working-tree', '--background');
  assert.match(background.stdout, /^Every customization of this repository loads in the review/);
  assert.match(background.stdout, /started in the background\.\nCheck it with: \/agy:status review-/);
  assert.ok(await settleJobs(runtime.stateRoot));
});

test('without a mode flag a direct call waits one slice, as the reference companion runs a review in the foreground', (t) => {
  const runtime = committed(t);
  write(runtime, 'a.txt', 'one\n');
  const run = call(runtime, '');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^Outcome: completed/m);
  assert.equal(readJson(join(jobDirs(runtime.stateRoot)[0], 'request.json')).wait, true);
});

test('a waiting review reports when its job folder vanishes', async (t) => {
  const runtime = committed(t);
  const workspace = workspaceKey(runtime.repo);
  const spawn = childProcess.spawn;
  let jobDir;
  const patch = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command !== process.execPath || args[0] !== COMPANION || args[1] !== 'worker') return spawn(command, args, options);
    const dir = join(runtime.stateRoot, 'workspaces', workspace.key, 'jobs', args.at(-1));
    jobDir = dir;
    // The handler reads the queued job before yielding to the event loop.
    setImmediate(() => rmSync(dir, { recursive: true }));
    return { pid: process.pid, once() {}, unref() {} };
  });
  syncBuiltinESMExports();
  try {
    const options = { 'state-root': runtime.stateRoot, session: SESSION, args: '--wait --scope working-tree' };
    const output = await captureRun(() => review(options, { ...runtime.env, BASH_DEFAULT_TIMEOUT_MS: '21000' }), runtime.repo);
    assert.ok(jobDir, output.stderr);
    assert.equal(existsSync(jobDir), false);
    assert.deepEqual(output, {
      code: 1,
      stdout: '',
      stderr: `usage_error: The record of job ${basename(jobDir)} no longer exists. A retention limit or a removal by hand took it, so its result cannot be shown.\n`,
    });
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a JSON review leaves the notice for one of two concurrent text reviews of either variant', async (t) => {
  const runtime = committed(t);
  const raw = '--scope working-tree';
  const jsonLaunch = call(runtime, raw, '--background', '--json');
  assert.equal(jsonLaunch.status, 0, jsonLaunch.stdout + jsonLaunch.stderr);
  assert.match(JSON.parse(jsonLaunch.stdout).job.id, /^review-/);
  assert.equal(existsSync(join(runtime.stateRoot, 'notices')), false);

  const execute = promisify(execFile);
  const options = { cwd: runtime.repo, env: runtime.env };
  const args = ['--state-root', runtime.stateRoot, '--session', SESSION, '--args', raw, '--background'];
  const [review, adversarial] = await Promise.all([
    execute(process.execPath, [COMPANION, 'review', ...args], options),
    execute(process.execPath, [COMPANION, 'adversarial-review', ...args], options),
  ]);
  assert.match(review.stdout, /Agy review job .* started in the background/);
  assert.match(adversarial.stdout, /Agy adversarial review job .* started in the background/);
  const notice = `${disclosureText('first-run').trim()}\n\n`;
  assert.equal([review, adversarial].filter(({ stdout }) => stdout.startsWith(notice)).length, 1);
  assert.equal(`${review.stdout}${adversarial.stdout}`.split(notice).length, 2);
  assert.ok(await settleJobs(runtime.stateRoot));
});

test('a review still active after its first wait slice prints the notice before the load disclosure and continuation', async (t) => {
  const runtime = committed(t);
  const release = join(runtime.base, 'release-review');
  const notice = `${disclosureText('first-run').trim()}\n\n`;
  try {
    const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait --scope working-tree'], {
      env: {
        ...runtime.env,
        BASH_DEFAULT_TIMEOUT_MS: '1000',
        FAKE_AGY_MODE: 'B-script',
        FAKE_AGY_FIXTURE: '1.5.20/B-hold-review',
        FAKE_AGY_HOLD_FILE: release,
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(run.stdout.startsWith(notice), 'the first-run notice must open the wait-slice output');
    const [load, hooks, ...continuation] = run.stdout.slice(notice.length).split('\n');
    assert.match(load, /^Every customization of this repository loads in the review: 0 hooks\.json files/);
    assert.equal(hooks, 'agy can start repository MCP server commands and run repository hook commands with your rights.');
    assert.match(continuation.join('\n'), /^Agy review job (review-[a-z0-9]+-[a-z0-9]+) started\.\nStill (?:running|queued) after \d+ s\.\nNext: status \1 --wait --timeout-ms \d+ --poll-interval-ms 2000\n$/);
  } finally {
    writeFileSync(release, '');
    assert.ok(await settleJobs(runtime.stateRoot), 'the released review must settle');
  }
  const [job] = jobDirs(runtime.stateRoot);
  assert.equal(readJson(join(job, 'result.json'))?.outcome.state, 'completed');

  const next = call(runtime, '--scope working-tree', '--background');
  assert.ok(await settleJobs(runtime.stateRoot));
  assert.equal(next.status, 0, next.stderr || next.stdout);
  assert.match(next.stdout, /^Every customization of this repository loads in the review/);
  assert.match(next.stdout, /Agy review job .* started in the background\./);
  assert.ok(!next.stdout.includes(notice));
});
