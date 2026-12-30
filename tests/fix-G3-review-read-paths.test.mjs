// SPDX-License-Identifier: Apache-2.0
/** @file Checks the read-path census of review and gate runs: win32 drive paths, read paths that the system refuses, failed read steps and the outside-read rule of gate runs. */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path, { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { GATE_SCHEMA_ASSET, gateKind } from '../plugins/agy/scripts/lib/kind-gate.mjs';
import { classifyJob } from '../plugins/agy/scripts/lib/outcome.mjs';
import { jobReadPaths, readPathsOf, resolveReadPath } from '../plugins/agy/scripts/lib/review-read-paths.mjs';
import { forAll } from './generators.mjs';
import { FIXTURES, PLUGIN_ROOT, makeTempDir } from './helpers.mjs';
import { jobDirs, makeRuntime, readJson, runCompanion } from './runtime-fixture.mjs';

const POSIX = process.platform !== 'win32';
const SESSION = '11111111-1111-4111-8111-111111111111';
const win = path.win32;

/**
 * Models drive C: of a Windows host for the resolver ports: the listed entries exist, names compare without case, and no entry is a link.
 *
 * @param {string[]} entries - The existing entries as drive-qualified paths in their stored case.
 * @returns {import('../plugins/agy/scripts/lib/review-read-paths.mjs').ReadPathPorts} The ports.
 */
const modelDrive = (entries) => {
  // WHY: a drive-relative name such as `\x` means the root of drive C: here, so every lookup resolves against C:\ first.
  const keyOf = (name) => win.resolve('C:\\', name).toLowerCase();
  const stored = new Map(entries.map((entry) => [keyOf(entry), win.resolve('C:\\', entry)]));
  return {
    path: win,
    exists: (name) => stored.has(keyOf(name)),
    lstat: (name) => (stored.has(keyOf(name)) ? { isSymbolicLink: () => false } : undefined),
    realpath: (name) => {
      if (!stored.has(keyOf(name))) throw Object.assign(new Error(`ENOENT: ${name}`), { code: 'ENOENT' });
      return stored.get(keyOf(name));
    },
  };
};

const readStep = (stepIndex, named, lastState = 'done') => ({ stepIndex, name: 'read_file', toolClass: 'read', lastState, open: lastState === 'active', path: named });

test('win32: read paths with a drive letter, a relative name, forward slashes or another case resolve on their own drive', () => {
  const ports = modelDrive(['C:\\', 'C:\\repo', 'C:\\repo\\src', 'C:\\repo\\src\\a.js', 'C:\\Users', 'C:\\Users\\me', 'C:\\Users\\me\\secret.txt', 'C:\\state', 'C:\\state\\context', 'C:\\state\\context\\0001.patch']);
  const steps = [
    readStep(1, 'C:\\repo\\src\\a.js'),
    readStep(2, 'src\\a.js'),
    readStep(3, 'C:/repo/src/a.js'),
    readStep(4, 'c:\\REPO\\src\\a.js'),
    readStep(5, 'C:\\repo\\new\\b.js'),
    readStep(6, 'C:\\Users\\me\\secret.txt'),
    readStep(7, 'C:\\repo\\..\\Users\\me\\secret.txt'),
    readStep(8, 'D:\\x\\y.txt'),
    readStep(9, 'C:\\state\\context\\0001.patch'),
  ];
  const placed = readPathsOf({ toolSteps: steps }, 'C:\\repo', 'C:\\state\\context', ports).map((entry) => [entry.stepIndex, entry.resolved, entry.inside]);
  assert.deepEqual(placed, [
    [1, 'C:\\repo\\src\\a.js', true],
    [2, 'C:\\repo\\src\\a.js', true],
    [3, 'C:\\repo\\src\\a.js', true],
    [4, 'C:\\repo\\src\\a.js', true],
    [5, 'C:\\repo\\new\\b.js', true],
    [6, 'C:\\Users\\me\\secret.txt', false],
    [7, 'C:\\Users\\me\\secret.txt', false],
    [8, null, false],
    [9, 'C:\\state\\context\\0001.patch', true],
  ]);
  const climb = readPathsOf({ toolSteps: [readStep(1, 'C:\\repo\\gone\\..\\..\\Users\\me\\secret.txt')] }, 'C:\\repo', null, ports);
  assert.deepEqual(
    climb.map((entry) => [entry.resolved, entry.inside]),
    [['C:\\Users\\me\\secret.txt', false]],
    'win32 resolves .. by name before any folder lookup, so a climb past a missing folder lands outside the root',
  );
});

test('a read path that the system refuses resolves to nothing and throws nothing: a file as a folder, a long name, a locked folder', { skip: !POSIX }, (t) => {
  const root = realpathSync(makeTempDir(t));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'calc.js'), 'export const x = 1;\n');
  assert.equal(resolveReadPath(join(root, 'src', 'calc.js', 'extra'), root), null, 'ENOTDIR');
  assert.equal(resolveReadPath(join(root, 'n'.repeat(300), 'x'), root), null, 'ENAMETOOLONG');
  if (process.getuid?.() !== 0) {
    const locked = join(root, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      assert.equal(resolveReadPath(join(locked, 'inner', 'file.txt'), root), null, 'EACCES');
    } finally {
      // WHY: the temporary folder can be removed only after its locked folder is open again.
      chmodSync(locked, 0o700);
    }
  }
});

test('generative: the resolver never throws, and an existing target resolves to its real path', { skip: !POSIX }, (t) => {
  const base = realpathSync(makeTempDir(t));
  const root = join(base, 'repo');
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  writeFileSync(join(root, 'src', 'calc.js'), 'x\n');
  writeFileSync(join(base, 'outside.txt'), 'o\n');
  symlinkSync('..', join(root, 'src', 'up'));
  symlinkSync(join(base, 'gone'), join(root, 'dangling'));
  const NAMES = ['src', 'deep', 'calc.js', 'up', 'dangling', 'missing', 'outside.txt', '.', '..', 'n'.repeat(300)];
  forAll(400, 17, (random) => {
    const names = Array.from({ length: 1 + Math.floor(random() * 5) }, () => NAMES[Math.floor(random() * NAMES.length)]);
    const named = random() < 0.5 ? names.join('/') : `${root}/${names.join('/')}`;
    const resolved = resolveReadPath(named, root);
    const target = named.startsWith('/') ? named : join(root, named);
    // WHY: the oracle is the operating system's realpath(3); the JavaScript realpathSync of Node.js 22 to 26 removes a `..` after a link by name.
    const real = existsSync(target) ? realpathSync.native(target) : null;
    if (resolved === null) return;
    assert.ok(path.isAbsolute(resolved) && path.normalize(resolved) === resolved, `${named} -> ${resolved}`);
    if (real !== null && named.startsWith('/')) assert.equal(resolved, real, named);
  });
});

test('an absolute read through a link and then .. resolves where the operating system reads it, never to a decoy of the same name', { skip: !POSIX }, (t) => {
  const base = realpathSync(makeTempDir(t));
  const root = join(base, 'repo');
  mkdirSync(join(base, 'elsewhere', 'deep'), { recursive: true });
  mkdirSync(root);
  writeFileSync(join(base, 'elsewhere', 'x.txt'), 'outside\n');
  writeFileSync(join(root, 'x.txt'), 'decoy\n');
  symlinkSync(join(base, 'elsewhere', 'deep'), join(root, 'out'));
  // WHY: the path is built as text, because path.join would remove the `..` by name before the resolver sees it.
  const read = `${root}/out/../x.txt`;
  assert.equal(resolveReadPath(read, root), join(base, 'elsewhere', 'x.txt'));
  const [placed] = readPathsOf({ toolSteps: [readStep(1, read, 'done')] }, root, null);
  assert.equal(placed.inside, false, 'the read counts as outside the repository');
});

test('the census places only read steps that reached DONE or stayed open; a failed read through a file decides nothing', { skip: !POSIX }, (t) => {
  const root = realpathSync(makeTempDir(t));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'calc.js'), 'export const x = 1;\n');
  const through = join(root, 'src', 'calc.js', 'extra');
  const steps = [readStep(1, through, 'error'), readStep(2, through, 'done'), readStep(3, join(root, 'src', 'calc.js'), 'active'), readStep(4, join(root, 'src', 'calc.js'), 'cancelled')];
  const placed = readPathsOf({ toolSteps: steps }, root, null).map((entry) => [entry.stepIndex, entry.resolved, entry.inside]);
  assert.deepEqual(placed, [
    [2, null, false],
    [3, join(root, 'src', 'calc.js'), true],
  ]);
});

test('a job context folder widens the readable folders only as a plain folder, never through a link', { skip: !POSIX }, (t) => {
  const base = realpathSync(makeTempDir(t));
  const root = join(base, 'repo');
  const plainJob = join(base, 'job-plain');
  const linkedJob = join(base, 'job-linked');
  const elsewhere = join(base, 'elsewhere');
  for (const dir of [root, join(plainJob, 'context'), linkedJob, elsewhere]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(plainJob, 'context', 'summary.md'), 'summary\n');
  writeFileSync(join(elsewhere, 'summary.md'), 'not a context file\n');
  symlinkSync(elsewhere, join(linkedJob, 'context'));
  const placed = (job, named) => jobReadPaths({ dir: job, request: { workspaceRoot: root } }, { toolSteps: [readStep(1, named)] }).map((entry) => entry.inside);
  assert.deepEqual(placed(plainJob, join(plainJob, 'context', 'summary.md')), [true]);
  assert.deepEqual(placed(linkedJob, join(linkedJob, 'context', 'summary.md')), [false], 'a read through a linked context folder lands outside');
  assert.deepEqual(placed(join(base, 'job-inline'), join(base, 'job-inline', 'context', 'x.md')), [false], 'a job without a context folder reads none');
});

test('review and gate reads may use the saved command output of their conversation', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const home = join(base, 'home');
  const linkedHome = join(base, 'linked-home');
  const root = join(base, 'repo');
  const brain = join(home, '.gemini', 'antigravity-cli', 'brain');
  const own = join(brain, SESSION);
  const output = join(own, '.system_generated', 'steps', '4', 'output.txt');
  const other = join(brain, '22222222-2222-4222-8222-222222222222');
  const outside = join(base, 'outside.txt');
  const escape = join(own, 'escape.txt');
  const deep = join(base, 'deep');
  const linkedDir = join(own, 'linked-dir');
  for (const dir of [linkedHome, root, path.dirname(output), other, deep]) mkdirSync(dir, { recursive: true });
  for (const file of [output, outside]) writeFileSync(file, 'output\n');
  symlinkSync(join(home, '.gemini'), join(linkedHome, '.gemini'));
  symlinkSync(outside, escape);
  symlinkSync(deep, linkedDir);
  const savedHome = process.env.HOME;
  t.after(() => { process.env.HOME = savedHome; });
  process.env.HOME = home;
  const place = (named, conversationId = SESSION) =>
    jobReadPaths({ dir: join(base, 'job'), request: { workspaceRoot: root } }, { conversationId, toolSteps: [readStep(4, named)] })[0].inside;
  assert.equal(place(output), true, 'own saved output');
  for (const named of [other, brain, `${own}/../${path.basename(other)}`, escape, outside, `${path.relative(root, linkedDir)}/../outside.txt`]) {
    assert.equal(place(named), false, named);
  }
  for (const id of [null, '..', path.basename(other)]) {
    assert.equal(place(output, id), false, String(id));
  }
  const missing = '33333333-3333-4333-8333-333333333333';
  assert.equal(place(join(brain, missing, 'output.txt'), missing), false, 'missing conversation folder');
  symlinkSync(other, join(brain, missing));
  assert.equal(place(other, missing), false, 'a linked id cannot claim another conversation');
  process.env.HOME = '';
  assert.equal(place(output), false, 'empty home');
  process.env.HOME = linkedHome;
  assert.equal(place(output), true, 'linked .gemini');
});

/**
 * Writes a scenario of the outside-read fixture whose outside read is replaced by one read step that ends in ERROR at a path through a regular file.
 *
 * @param {string} dir - The folder of the scenario file.
 * @returns {string} The scenario path.
 */
const failedReadScenario = (dir) => {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'R-outside-read-sp07.json'), 'utf8'));
  const stream = fixture.stream.filter((event) => event.step_update?.step_index !== 10);
  const finish = stream.findIndex((event) => event.step_update?.step_type === 'finish');
  const step = (state, extra = {}) => ({
    event: 'step_update',
    step_update: { conversation_id: '${CONVERSATION_ID}', step_index: 10, state, step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '${CWD}/src/calc.js/extra' }, ...extra } },
  });
  stream.splice(finish, 0, step('ACTIVE'), step('ERROR', { error: { type: 'TOOL_ERROR', message: 'not a directory' } }));
  const file = join(dir, 'failed-read-scenario.json');
  writeFileSync(file, JSON.stringify({ ...fixture, name: 'failed-read-through-file', stream }));
  return file;
};

test('a review whose failed read step names a path through a regular file still ends with a classification and a result', { skip: !POSIX }, (t) => {
  const base = makeTempDir(t);
  const runtime = makeRuntime(t, { extra: { FAKE_AGY_MODE: 'R-probe', FAKE_AGY_SCENARIO: failedReadScenario(base) } });
  const run = runCompanion(runtime, ['review', '--state-root', runtime.stateRoot, '--session', SESSION, '--args', '--wait']);
  assert.equal(run.status, 0, run.stderr);
  const [dir] = jobDirs(runtime.stateRoot);
  const result = readJson(join(dir, 'result.json'));
  assert.ok(result, `result.json exists: ${run.stdout}`);
  assert.deepEqual([result.outcome.state, result.outcome.failureClass], ['completed', null], run.stdout);
  assert.deepEqual(result.readPaths.map((entry) => entry.stepIndex), [2], 'only the DONE read of src/calc.js is placed');
});

const GATE_VERDICT = { decision: 'ALLOW', reason: 'The change is fine.', paths: [] };

const gateFacts = (toolSteps) => ({
  exit: { code: 0, signal: null, spawnError: null },
  conversationId: '11111111-2222-4333-8444-555555555555',
  resultStatus: 'success',
  rawResultStatus: 'SUCCESS',
  finishedReason: null,
  structuredOutput: GATE_VERDICT,
  response: JSON.stringify(GATE_VERDICT),
  responseText: JSON.stringify(GATE_VERDICT),
  denials: [],
  agyError: null,
  decodeFailures: 0,
  unknownEvents: 0,
  stderrTail: '',
  agyVersion: '1.5.25',
  promptSent: true,
  pluginStop: null,
  confirmation: { ok: true, problems: [], savedPermission: null },
  init: { cwd: '/repo', permissionMode: 'request-review', model: null, agent: null, toolCount: 60, schemaAccepted: true },
  toolSteps,
  otherToolErrors: [],
});

test('a gate run that completes a read outside the repository ends failed with outside_read, as a review does', async (t) => {
  const base = realpathSync(makeTempDir(t));
  const root = join(base, 'repo');
  const dir = join(base, 'job');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(base, 'secret.txt'), 'secret\n');
  const schemaText = readFileSync(join(PLUGIN_ROOT, 'schemas', GATE_SCHEMA_ASSET), 'utf8');
  writeFileSync(join(dir, 'assets', GATE_SCHEMA_ASSET), schemaText);
  const job = { id: 'gate-x', dir, request: { kind: 'gate', workspaceRoot: root }, stateRoot: join(base, 'state') };
  const classify = async (toolSteps) => {
    const facts = gateFacts(toolSteps);
    const verified = await gateKind.verify(job, facts);
    const input = { kind: 'gate', request: job.request, runFacts: facts, supervisionFacts: null, jobFacts: { cancelRequested: false, workspaceRoot: root, contextDir: null, ...verified }, expectation: { schema: JSON.parse(schemaText) } };
    return { verified, classification: classifyJob(input) };
  };
  const outside = await classify([readStep(4, join(base, 'secret.txt'))]);
  assert.deepEqual(outside.verified.readPaths.map((entry) => [entry.stepIndex, entry.inside]), [[4, false]]);
  assert.deepEqual([outside.classification.slot, outside.classification.outcome.state, outside.classification.outcome.failureClass], ['5', 'failed', 'outside_read']);
  const inside = await classify([readStep(4, join(root, 'src', 'a.js'))]);
  assert.deepEqual(inside.verified.readPaths.map((entry) => [entry.stepIndex, entry.inside]), [[4, true]]);
  assert.notEqual(inside.classification.slot, '5', 'a read inside the repository decides nothing');
});
