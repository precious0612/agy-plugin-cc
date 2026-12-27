// SPDX-License-Identifier: Apache-2.0
/** @file Checks when the command executor starts a command, how it stops one and what it reports, with a stand-in for the confinement. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { createExecutor, endOf } from '../plugins/agy/scripts/lib/executor.mjs';
import { toolchainProblem } from '../plugins/agy/scripts/lib/executor-toolchain.mjs';
import { makeTempDir } from './helpers.mjs';

// WHY: these tests are about the executor itself; the real confinement is checked in the confinement tests.
const STAND_IN = Object.freeze({
  provider: (rules, program) => ({ ok: true, provider: 'stand-in', limits: ['none'], filter: null, ...program }),
  check: async () => ({ ok: true }),
});

const prepare = (t, isolation = STAND_IN) => {
  const root = makeTempDir(t);
  const at = (...parts) => join(root, ...parts);
  const config = { home: at('home'), dataRoot: at('data'), stateFolder: at('data', 'state'), workFolder: at('data', 'work'), toolchain: [at('tools')], searchPath: [at('tools', 'bin')] };
  const [copy, scratch, checkFolder] = ['copy', 'scratch', 'check'].map((name) => at('data', 'work', 't1', name));
  for (const path of [config.home, config.stateFolder, at('tools', 'bin'), copy, scratch, checkFolder, at('source')]) mkdirSync(path, { recursive: true });
  const executor = createExecutor(config, isolation);
  const shell = (line, more = {}) => ({ command: '/bin/sh', args: ['-c', line], copy, scratch, checkFolder, timeoutMs: 20_000, maxOutputBytes: 10_000, ...more });
  return { at, config, copy, scratch, executor, shell, run: (line, more, options) => executor.run(executor.release(shell(line, more)), options) };
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pidsIn = (path) => readFileSync(path, 'utf8').trim().split('\n').map(Number);
const settled = async (holds) => {
  for (let tries = 0; tries < 100 && !holds(); tries += 1) await new Promise((done) => setTimeout(done, 20));
  return holds();
};

test('Executor: a command runs once for its release, and nothing else starts it', async (t) => {
  const { executor, shell, copy } = prepare(t);
  const line = 'echo ran >> runs; cat runs';
  const release = executor.release(shell(line));
  const forged = [{}, Object.freeze({}), null, undefined, 'release', JSON.parse(JSON.stringify(release)), shell(line), structuredClone(release)];
  for (const ticket of forged) assert.deepEqual(await executor.run(ticket), { started: false, code: 'not_released', reason: 'the command has no valid release' });
  assert.equal(existsSync(join(copy, 'runs')), false);
  const answers = await Promise.all([executor.run(release), executor.run(release), executor.run(release)]);
  assert.deepEqual(answers.map(({ started }) => started).sort(), [false, false, true]);
  assert.equal((await executor.run(release)).code, 'not_released');
  assert.equal(readFileSync(join(copy, 'runs'), 'utf8'), 'ran\n');
  const other = prepare(t);
  assert.equal((await other.executor.run(executor.release(shell(line)))).code, 'not_released', 'a release belongs to its executor');
});

test('Executor: a change of the command after its release has no effect', async (t) => {
  const { executor, shell } = prepare(t);
  const command = shell('echo first');
  const release = executor.release(command);
  command.args[1] = 'echo second';
  command.command = '/usr/bin/false';
  assert.equal((await executor.run(release)).stdout.text, 'first\n');
});

test('Executor: a start that fails also uses up the release', async (t) => {
  const { executor, shell } = prepare(t);
  const release = executor.release({ ...shell(''), command: '/nowhere/program' });
  assert.deepEqual(await executor.run(release), { started: false, code: 'start_failed', reason: 'the program could not start: ENOENT' });
  assert.equal((await executor.run(release)).code, 'not_released');
});

test('Executor: a start that fails at once is reported with its code', async (t) => {
  const broken = { ...STAND_IN, provider: (rules, program) => ({ ...STAND_IN.provider(rules, program), cwd: 7 }) };
  assert.deepEqual(await prepare(t, broken).run('true'), { started: false, code: 'start_failed', reason: 'the program could not start: ERR_INVALID_ARG_TYPE' });
});

test('Executor: a command of the wrong form is refused with a report, not with an exception', async (t) => {
  const { run } = prepare(t);
  const forms = [{ command: 'sh' }, { command: '' }, { command: undefined }, { command: 7 }, { command: '/bin/\0sh' }, { args: undefined }, { args: '-c' }, { args: ['a', 7] }, { args: ['with a \0 byte'] }, { copy: undefined }, { scratch: 7 }];
  for (const form of forms) assert.equal((await run('', form)).code, 'command_unusable', JSON.stringify(form));
});

test('Executor: a cancel before or during the self-check starts nothing', async (t) => {
  const before = prepare(t);
  assert.equal((await before.run('echo x > ran', {}, { signal: AbortSignal.abort() })).code, 'cancelled');
  const stop = new AbortController();
  const during = prepare(t, { ...STAND_IN, check: async () => (stop.abort(), { ok: true }) });
  assert.equal((await during.run('echo x > ran', {}, { signal: stop.signal })).code, 'cancelled');
  for (const { copy } of [before, during]) assert.equal(existsSync(join(copy, 'ran')), false);
});

test('Executor: a refused or failed self-check starts nothing, and the reason names no path', async (t) => {
  const refusal = { ok: false, code: 'confinement_unavailable', reason: 'the program can signal the component' };
  const cases = [
    [{ ...STAND_IN, check: async () => refusal }, refusal.reason],
    [{ ...STAND_IN, check: async () => { throw new Error('EEXIST: /home/caller/x'); } }, 'the self-check of the confinement failed'],
    [{ ...STAND_IN, provider: () => refusal }, refusal.reason],
  ];
  for (const [isolation, reason] of cases) {
    const { run, copy } = prepare(t, isolation);
    assert.deepEqual(await run('echo x > ran'), { started: false, code: 'confinement_unavailable', reason });
    assert.equal(existsSync(join(copy, 'ran')), false);
  }
});

test('Executor: a command with a folder outside the work folder, such as the source of the user, is refused', async (t) => {
  const { at, config, run, copy } = prepare(t);
  symlinkSync(at('source'), at('data', 'work', 't1', 'link'));
  writeFileSync(at('data', 'work', 't1', 'file'), '');
  const wrong = [at('source'), config.workFolder, config.dataRoot, config.stateFolder, at('data', 'work', 't1', 'link'), at('data', 'work', 't1', 'file'), at('data', 'work', 'absent'), `${copy}/../copy`, `${copy}/`];
  for (const folder of ['copy', 'scratch', 'checkFolder']) {
    for (const path of wrong) assert.deepEqual(await run('echo x > ran', { [folder]: path }), { started: false, code: 'command_unusable', reason: 'a folder of the command is missing or lies outside the work folder' }, `${folder} ${path}`);
  }
  for (const more of [{ timeoutMs: 0 }, { timeoutMs: 2 ** 31 }, { timeoutMs: 1.5 }, { timeoutMs: Number.NaN }, { maxOutputBytes: 0 }, { maxOutputBytes: 16 * 1024 * 1024 + 1 }]) assert.equal((await run('echo x > ran', more)).code, 'command_unusable', JSON.stringify(more));
  assert.deepEqual([copy, at('source')].map((folder) => existsSync(join(folder, 'ran'))), [false, false]);
});

test('Executor: the command gets four variables and nothing of this process', async (t) => {
  process.env.EXAMPLE_CREDENTIAL = 'synthetic';
  t.after(() => delete process.env.EXAMPLE_CREDENTIAL);
  const { at, run, scratch } = prepare(t);
  const { stdout } = await run('env');
  const variables = Object.fromEntries(stdout.text.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  // WHY: the shell itself adds these to what it hands on.
  for (const name of ['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING']) delete variables[name];
  assert.deepEqual(variables, { PATH: `${at('tools', 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: scratch, TMPDIR: scratch, LANG: 'C' });
});

test('Executor: the report tells an exit code, a signal and the output apart', async (t) => {
  const { run } = prepare(t);
  const { durationMs, ...failed } = await run('echo out; echo err >&2; exit 3');
  assert.ok(durationMs >= 0 && durationMs < 20_000);
  assert.deepEqual(failed, { started: true, ended: 'exit', exitCode: 3, signal: null, stdout: { text: 'out\n', cut: false }, stderr: { text: 'err\n', cut: false }, writers: 'unproven', provider: 'stand-in', limits: ['none'] });
  const killed = await run('kill -KILL $$');
  assert.deepEqual([killed.ended, killed.exitCode, killed.signal], ['exit', null, 'SIGKILL'], 'a command that ends itself was not stopped by the executor');
});

test('Executor: a stop counts only when the command died from it or never reported an end', () => {
  const died = { exited: true, signal: 'SIGKILL' };
  assert.equal(endOf('timeout', died), 'timeout');
  assert.equal(endOf('cancel', died), 'cancel');
  assert.equal(endOf('timeout', { exited: false, signal: null }), 'timeout');
  assert.equal(endOf('timeout', { exited: true, signal: null }), 'exit');
  assert.equal(endOf('cancel', { exited: true, signal: 'SIGTERM' }), 'exit');
  assert.equal(endOf(null, died), 'exit');
});

const STUBBORN = {
  'that ignores the polite signal': "trap '' TERM; echo $$ >> pids; sh -c 'trap \"\" TERM; echo $$ >> pids; sleep 30' & sleep 30",
  'that has stopped itself': "echo $$ >> pids; sh -c 'echo $$ >> pids; sleep 30' & sleep 0.2; kill -STOP $$; sleep 30",
};

test('Executor: the time limit ends the command and its children', async (t) => {
  await Promise.all(Object.entries(STUBBORN).map(async ([name, line]) => {
    const { run, copy } = prepare(t);
    // WHY: on a busy machine the child of the command needs a moment to start, and only then does its end show anything.
    const report = await run(line, { timeoutMs: 3000 });
    assert.deepEqual([report.ended, report.exitCode, report.signal], ['timeout', null, 'SIGKILL'], name);
    assert.ok(report.durationMs >= 2950 && report.durationMs < 8000, `${name}: ${report.durationMs} ms`);
    const pids = pidsIn(join(copy, 'pids'));
    assert.equal(pids.length, 2, `${name}: the command and its child had started`);
    assert.ok(await settled(() => !pids.some(alive)), `${name}: nothing is left`);
  }));
});

test('Executor: a cancel ends the command and its children, and a second or late cancel changes nothing', async (t) => {
  for (const [name, line] of Object.entries(STUBBORN)) {
    const { run, copy } = prepare(t);
    const stop = new AbortController();
    const running = run(line, {}, { signal: stop.signal });
    assert.ok(await settled(() => existsSync(join(copy, 'pids')) && pidsIn(join(copy, 'pids')).length === 2), name);
    stop.abort();
    stop.abort();
    const report = await running;
    assert.deepEqual([report.ended, report.signal], ['cancel', 'SIGKILL'], name);
    assert.ok(await settled(() => !pidsIn(join(copy, 'pids')).some(alive)), name);
  }
  const { run } = prepare(t);
  const late = new AbortController();
  const report = await run('echo done', {}, { signal: late.signal });
  late.abort();
  assert.equal(report.ended, 'exit');
});

test('Executor: endless output stays within its bound while this process keeps working', async (t) => {
  const { run } = prepare(t);
  let ticks = 0;
  const timer = setInterval(() => (ticks += 1), 20);
  t.after(() => clearInterval(timer));
  const report = await run('yes & yes >&2', { timeoutMs: 700, maxOutputBytes: 5000 });
  assert.equal(report.ended, 'timeout');
  for (const { text, cut } of [report.stdout, report.stderr]) assert.deepEqual([text.length, cut], [5000, true]);
  assert.ok(ticks > 5, `${ticks} ticks`);
});

test('Executor: output up to the bound is complete, and one byte more is reported as cut', async (t) => {
  const { run } = prepare(t);
  for (const [bytes, cut] of [[99, false], [100, false], [101, true]]) {
    const { stdout } = await run(`head -c ${bytes} /dev/zero | tr '\\0' x`, { maxOutputBytes: 100 });
    assert.deepEqual([stdout.text.length, stdout.cut], [Math.min(bytes, 100), cut], `${bytes} bytes`);
  }
});

test('Executor: long output arrives unchanged, also in small pieces', async (t) => {
  const { run } = prepare(t);
  const line = 'const text = Array.from({ length: 30000 }, (_, index) => String(index)).join(" "); for (let at = 0; at < text.length; at += 997) require("node:fs").writeSync(1, text.slice(at, at + 997));';
  const { stdout } = await run('', { command: process.execPath, args: ['-e', line], maxOutputBytes: 1_000_000 });
  assert.deepEqual([stdout.cut, stdout.text === Array.from({ length: 30_000 }, (_, index) => String(index)).join(' ')], [false, true]);
});

test('Executor: a child that is left behind ends with the command', async (t) => {
  const { run, copy } = prepare(t);
  const report = await run('sleep 30 & echo $! > pids; echo done');
  assert.deepEqual([report.ended, report.exitCode, report.stdout], ['exit', 0, { text: 'done\n', cut: false }]);
  assert.ok(report.durationMs < 5000);
  assert.ok(await settled(() => !pidsIn(join(copy, 'pids')).some(alive)));
});

test('Executor: a child in its own session that keeps the output open cannot hold the report back, and nobody claims that it stopped', async (t) => {
  const { run, copy } = prepare(t);
  const startedAt = Date.now();
  const line = 'const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] }); require("node:fs").writeFileSync("pids", String(child.pid)); child.unref(); console.log("done");';
  const report = await run('', { command: process.execPath, args: ['-e', line] });
  const [daemon] = pidsIn(join(copy, 'pids'));
  const survived = alive(daemon);
  if (survived) process.kill(daemon, 'SIGKILL');
  assert.ok(Date.now() - startedAt < 15_000);
  assert.deepEqual([survived, report.ended, report.stdout, report.writers], [true, 'exit', { text: 'done\n', cut: true }, 'unproven']);
});

test('Executor: only a namespace whose first process is gone proves that every writer has stopped', async (t) => {
  // WHY: this stand-in speaks to the executor as the tool of Linux does: it takes the filter from one descriptor and reports the first process on the next.
  const reporting = (report) => ({
    ...STAND_IN,
    provider: (rules, { command, args, ...rest }) => ({
      ...STAND_IN.provider(rules, rest), filter: Buffer.from('filter'), command: '/bin/sh', args: ['-c', 'test "$(cat <&3)" = filter || exit 9; printf %s "$0" >&4; exec "$@" 3<&- 4>&-', report, command, ...args],
    }),
  });
  const gone = spawnSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
  const ending = spawn('/bin/sleep', ['2'], { stdio: 'ignore' });
  const cases = [
    [`{ "child-pid": ${ending.pid} }\n`, 'stopped'],
    [`{ "child-pid": ${gone}, "net-namespace": 1 }\n{ "exit-code": 0 }\n`, 'stopped'],
    [`{ "child-pid": ${process.pid} }\n`, 'unproven'],
    ['{ "exit-code": 0 }\n', 'unproven'],
    ['', 'unproven'],
  ];
  const writers = await Promise.all(cases.map(async ([report]) => {
    const answer = await prepare(t, reporting(report)).run('echo ran');
    assert.deepEqual([answer.exitCode, answer.stdout.text], [0, 'ran\n'], report);
    return answer.writers;
  }));
  assert.deepEqual(writers, cases.map(([, expected]) => expected));
});

const toolFolder = (t) => {
  const root = makeTempDir(t);
  const at = (...parts) => join(root, ...parts);
  for (const path of [at('home', '.ssh', 'keys'), at('home', '.config', 'gh'), at('home', '.unknown'), at('home', 'Library', 'Tools'), at('home', '.local', 'share', 'node', 'bin'), at('home', '.local', 'bin'), at('home', '.local', 'state', 'app'), at('home', '.nvm'), at('home', 'tools', 'bin'), at('data', 'work', 'tools'), at('opt', 'tools', 'bin')]) mkdirSync(path, { recursive: true });
  const problemOf = (toolchain, searchPath = [], most) => toolchainProblem({ toolchain, searchPath, home: at('home'), dataRoot: at('data') }, most);
  return { at, problemOf };
};

test('Executor toolchain: a tool folder beside or inside the home folder is accepted', async (t) => {
  const { at, problemOf } = toolFolder(t);
  assert.equal(await problemOf([]), null);
  assert.equal(await problemOf([at('opt', 'tools'), at('home', 'tools')], [at('opt', 'tools', 'bin'), at('home', 'tools')]), null);
  assert.equal(await problemOf([at('home', '.local', 'share', 'node'), at('home', '.local', 'bin'), at('home', '.nvm')]), null, 'the folders of tool installers are open');
});

test('Executor toolchain: a folder that opens the home folder, the data root or a private place is refused', async (t) => {
  const { at, problemOf } = toolFolder(t);
  symlinkSync(at('home'), at('link'));
  writeFileSync(at('file'), '');
  const cases = [
    [at('home'), /contains the home folder/], ['/', /contains the home folder/], [at(), /contains the home folder/],
    [at('data'), /overlaps the data root/], [at('data', 'work', 'tools'), /overlaps the data root/],
    ...[['.ssh'], ['.ssh', 'keys'], ['.config'], ['.config', 'gh'], ['.unknown'], ['Library'], ['Library', 'Tools'], ['.local'], ['.local', 'share'], ['.local', 'state'], ['.local', 'state', 'app']].map((parts) => [at('home', ...parts), /lies in a private folder/]),
    ...[at('link'), at('file'), at('absent'), `${at('opt', 'tools')}/`, 'opt/tools'].map((path) => [path, /does not exist or is not named by its stored path/]),
  ];
  for (const [folder, reason] of cases) {
    const problem = await problemOf([folder]);
    assert.match(problem ?? 'accepted', reason, folder);
    assert.ok(!problem.includes('/'), 'the reason names no path');
  }
  for (const folder of [at('home'), at('opt'), `${at('opt', 'tools', 'bin')}:${at('home')}`]) assert.match(await problemOf([at('opt', 'tools')], [folder]), /a search folder lies outside/, folder);
});

test('Executor toolchain: a file that looks like a secret refuses the folder, at any depth and also as a link', async (t) => {
  const { at, problemOf } = toolFolder(t);
  const deep = at('opt', 'tools', 'lib', 'a');
  const secrets = ['.netrc', '.git-credentials', '.pypirc', '.env', 'credentials', '.credentials.json', 'credentials.json', 'credentials.toml', 'auth.json', 'id_rsa', 'id_ed25519', 'login.keychain-db', 'login.keyring'];
  for (const name of secrets) {
    const folder = join(deep, name.replaceAll('.', '_'));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), 'synthetic');
    assert.match((await problemOf([folder])) ?? 'accepted', /looks like a secret/, name);
  }
  assert.match(await problemOf([at('opt', 'tools')]), /looks like a secret/);
  const linked = at('opt', 'linked');
  mkdirSync(linked);
  symlinkSync('/nowhere', join(linked, 'id_rsa'));
  assert.match(await problemOf([linked]), /looks like a secret/);
  const usual = at('opt', 'usual');
  mkdirSync(join(usual, 'credentials'), { recursive: true });
  for (const name of ['id_rsa.pub', 'env', '.env.example', 'credentials.md', 'README.md']) writeFileSync(join(usual, name), '');
  writeFileSync(join(usual, '.npmrc'), 'fund=false\n');
  assert.equal(await problemOf([usual]), null, 'similar names, a folder and harmless settings are no secret');
  for (const [name, setting] of [['.npmrc', '_authToken'], ['.npmrc', '_password'], [join('etc', 'npmrc'), '_authToken']]) {
    const tools = at('opt', `npm-${name.replaceAll('/', '-')}-${setting}`);
    mkdirSync(join(tools, 'etc'), { recursive: true });
    writeFileSync(join(tools, name), `//registry.example/:${setting}=synthetic\n`);
    assert.match((await problemOf([tools])) ?? 'accepted', /looks like a secret/, `${name} ${setting}`);
  }
});

test('Executor toolchain: a pipe with the name of a settings file does not hold the search up', { timeout: 10_000 }, async (t) => {
  const { at, problemOf } = toolFolder(t);
  assert.equal(spawnSync('mkfifo', [at('opt', 'tools', '.npmrc')]).status, 0);
  assert.equal(await problemOf([at('opt', 'tools')]), null);
});

test('Executor toolchain: a folder that cannot be looked through completely is refused', async (t) => {
  const { at, problemOf } = toolFolder(t);
  const tools = at('opt', 'tools');
  for (const name of ['a', 'b', 'c']) writeFileSync(join(tools, name), '');
  assert.equal(await problemOf([tools], [], 4), null);
  assert.match(await problemOf([tools], [], 3), /too many files/);
  const closed = join(tools, 'closed');
  mkdirSync(closed, { mode: 0o000 });
  const problem = await problemOf([tools]);
  chmodSync(closed, 0o700);
  // WHY: root reads every folder, so nothing is closed for it.
  if (process.getuid() !== 0) assert.match(problem, /cannot be looked through/);
});

test('Executor: every command looks at the tool folders again, and a refused folder starts nothing', async (t) => {
  const { at, run, copy } = prepare(t);
  assert.equal((await run('true')).exitCode, 0);
  writeFileSync(at('tools', '.netrc'), 'synthetic');
  assert.deepEqual(await run('echo x > ran'), { started: false, code: 'toolchain_refused', reason: 'a tool folder holds a file that looks like a secret' });
  assert.equal(existsSync(join(copy, 'ran')), false);
  rmSync(at('tools', '.netrc'));
  assert.equal((await run('true')).exitCode, 0, 'a refusal does not stick');
});
