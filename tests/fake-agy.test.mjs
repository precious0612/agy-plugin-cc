// SPDX-License-Identifier: Apache-2.0
/** @file Checks the fake agy and its fixtures, which every runtime test relies on. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FAKE_AGY, FIXTURES, fakeAgyEnv, makeTempDir, parseNdjson, runNode, startNode } from './helpers.mjs';

const USER_EVENT = `${JSON.stringify({ event: 'user', message: { content: 'Review the change.' } })}\n`;
// WHY: fixtures come from design-phase runs; none may carry a local path, an account name, an e-mail or a token form.
const LEAK = /\/private\/|\/Users\/|\/home\/|@[A-Za-z0-9-]+\.[A-Za-z]{2,}|ya29\.|1\/\/0|AIza|-----BEGIN/;

const linesOf = (record, name) => {
  const path = join(record, `${name}.ndjson`);
  return existsSync(path) ? parseNdjson(readFileSync(path, 'utf8')) : [];
};

const until = async (condition) => {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'the condition holds within 10 seconds');
    await new Promise((done) => setTimeout(done, 10));
  }
};

/**
 * Starts the fake on the scenario that waits for a stop signal, and resolves once it wrote its first line.
 *
 * @param {import('node:test').TestContext} t - The test context, which ends a child that is still alive.
 * @returns {Promise<{child: import('node:child_process').ChildProcess, record: string, exited: Promise<void>}>} The child, its record folder and its end.
 */
const startWaiting = async (t) => {
  const record = makeTempDir(t);
  const child = startNode(FAKE_AGY, ['--output-format', 'stream-json'], { cwd: makeTempDir(t), env: fakeAgyEnv({ fixture: '1.5.20/cancel-sp09a', record }) });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((done) => child.once('exit', () => done()));
  await new Promise((done) => child.stdout.once('data', () => done()));
  return { child, record, exited };
};

const fixtureFiles = () =>
  readdirSync(FIXTURES).flatMap((version) =>
    readdirSync(join(FIXTURES, version)).map((name) => ({ version, name, path: join(FIXTURES, version, name) })),
  );

test('--version prints the configured version', () => {
  const out = runNode(FAKE_AGY, ['--version'], { env: fakeAgyEnv({ version: '1.5.25' }) });
  assert.equal(out.status, 0);
  assert.equal(out.stdout, '1.5.25\n');
});

test('the synthetic SP-07 review replays 8 lines with the run values filled in', (t) => {
  const cwd = makeTempDir(t);
  const schemaPath = join(cwd, 'schema.json');
  writeFileSync(schemaPath, JSON.stringify({ type: 'object' }));
  const out = runNode(
    FAKE_AGY,
    ['--input-format', 'stream-json', '--output-format', 'stream-json', '--json-schema', schemaPath],
    { cwd, input: USER_EVENT, env: fakeAgyEnv({ fixture: '1.5.20/review-schema-sp07' }) },
  );
  assert.equal(out.status, 0);
  const lines = parseNdjson(out.stdout);
  assert.equal(lines.length, 8);
  assert.equal(lines[0].event, 'init');
  assert.equal(lines[0].init.cwd, cwd);
  assert.deepEqual(lines[0].init.json_schema, { type: 'object' });
  assert.equal(lines[3].step_update.tool_info.parameters.Path, join(cwd, 'src/calc.js'));
  assert.equal(lines[6].step_update.step_type, 'finish');
  const result = lines[7].result;
  assert.equal(result.status, 'SUCCESS');
  assert.equal(result.structured_output.verdict, 'needs-attention');
  assert.deepEqual(result.structured_output.findings.map((f) => [f.severity, f.line_start]), [['high', 5], ['medium', 4]]);
  assert.equal(result.structured_output.next_steps.length, 3);
  assert.ok(lines.every((line) => !line.step_update || line.step_update.conversation_id === result.conversation_id));
});

test('--conversation sets the conversation id of the replay', (t) => {
  const cwd = makeTempDir(t);
  const id = '11111111-2222-4333-8444-555555555555';
  const out = runNode(FAKE_AGY, ['--conversation', id, '--output-format', 'stream-json'], {
    cwd,
    input: USER_EVENT,
    env: fakeAgyEnv({ fixture: '1.5.20/resume-softdeny-sp09b' }),
  });
  const lines = parseNdjson(out.stdout);
  assert.equal(lines[0].conversation_id, id);
  assert.ok(lines.at(-1).result.denied_actions.length > 0);
  assert.match(out.stderr, /auto-denied/);
});

test('the permissions probe answers with the deny list of the settings overlay', (t) => {
  const dir = makeTempDir(t);
  const settings = join(dir, 'profile.json');
  writeFileSync(settings, JSON.stringify({ permissions: { deny: ['write_file(*)', 'command(*)'] } }));
  const out = runNode(FAKE_AGY, ['-p', '/permissions', '--output-format', 'json', '--settings', settings], {
    env: fakeAgyEnv({ fixture: '1.5.25/permissions-sp06b' }),
  });
  assert.equal(out.status, 0);
  const envelope = JSON.parse(out.stdout);
  assert.equal(envelope.command.name, 'permissions');
  assert.deepEqual(envelope.command.data.permissions.at(-1), { scope: 'global', deny: ['write_file(*)', 'command(*)'] });
  assert.equal(envelope.response, 'global\tdeny\twrite_file(*)\nglobal\tdeny\tcommand(*)\n');
});

test('the SP-09 cancel scenario waits for SIGINT, then reports an interrupted result', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = makeTempDir(t);
  const record = makeTempDir(t);
  const child = startNode(FAKE_AGY, ['--output-format', 'stream-json'], {
    cwd,
    env: fakeAgyEnv({ fixture: '1.5.20/cancel-sp09a', record }),
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stdin.end(USER_EVENT);
  await new Promise((done) => {
    const poll = setInterval(() => {
      // WHY: init lists run_command among its tools, so only the tool step itself shows that the stream reached the command.
      if (stdout.includes('"step_type":"tool"')) {
        clearInterval(poll);
        done();
      }
    }, 20);
  });
  child.kill('SIGINT');
  const code = await new Promise((done) => child.on('exit', done));
  assert.equal(code, 1);
  const result = parseNdjson(stdout).at(-1).result;
  assert.deepEqual([result.status, result.finished_reason], ['ERROR', 'interrupted']);
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  const survivor = calls.find((c) => c.kind === 'survivor');
  assert.ok(survivor.pid > 0);
  process.kill(survivor.pid, 'SIGKILL');
});

test('every fixture names its provenance and carries no local or personal data', () => {
  const files = fixtureFiles();
  assert.ok(files.length >= 10);
  for (const { version, name, path } of files) {
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, LEAK, `${version}/${name}`);
    const scenario = JSON.parse(text);
    assert.ok(['recorded', 'synthetic'].includes(scenario.provenance.kind), `${version}/${name}`);
    for (const line of scenario.stream) {
      assert.ok(['init', 'step_update', 'result'].includes(line.event), `${version}/${name}`);
    }
  }
});

test('the record counts a complete prompt with its exact bytes, apart from the call', (t) => {
  const record = makeTempDir(t);
  const body = `${JSON.stringify({ event: 'user', message: { content: 'Prüfe "das"\\r\\n 变更 ' } })}\r\n  \n`;
  const out = runNode(FAKE_AGY, ['--output-format', 'stream-json'], { cwd: makeTempDir(t), input: body, env: fakeAgyEnv({ fixture: '1.5.20/review-schema-sp07', record }) });
  assert.equal(out.status, 0, out.stderr);
  const [start, ...moreStarts] = linesOf(record, 'starts');
  assert.deepEqual(moreStarts, []);
  assert.deepEqual(start.argv, ['--output-format', 'stream-json']);
  assert.deepEqual(linesOf(record, 'bodies'), [
    { pid: start.pid, state: 'started' },
    { pid: start.pid, state: 'complete', bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') },
  ]);
  assert.deepEqual(linesOf(record, 'calls').map((call) => [call.kind, call.stdin]), [['stream', body]]);
});

test('a call without a prompt and a call that fails at once count as starts and as no prompt', (t) => {
  const record = makeTempDir(t);
  assert.equal(runNode(FAKE_AGY, ['--version'], { env: fakeAgyEnv({ record }) }).status, 0);
  assert.equal(runNode(FAKE_AGY, ['--output-format', 'stream-json'], { input: USER_EVENT, env: fakeAgyEnv({ record, extra: { FAKE_AGY_MODE: '../escape' } }) }).status, 2);
  assert.deepEqual(linesOf(record, 'starts').map((start) => start.argv), [['--version'], ['--output-format', 'stream-json']]);
  assert.deepEqual(linesOf(record, 'bodies'), []);
});

test('an input that closes without a byte is no prompt', (t) => {
  const record = makeTempDir(t);
  const out = runNode(FAKE_AGY, ['--output-format', 'stream-json'], { cwd: makeTempDir(t), input: '', env: fakeAgyEnv({ fixture: '1.5.20/review-schema-sp07', record }) });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(linesOf(record, 'bodies'), []);
});

test('a prompt that is sent before the first line is recorded, also when the run stops right after init or never gets there', { skip: process.platform === 'win32' }, async (t) => {
  for (const extra of [{ FAKE_AGY_DELAY_MS: '100' }, { FAKE_AGY_MODE: 'R-init-hang' }]) {
    const record = makeTempDir(t);
    const child = startNode(FAKE_AGY, ['--output-format', 'stream-json'], { cwd: makeTempDir(t), env: fakeAgyEnv({ fixture: '1.5.20/cancel-sp09a', record, extra }) });
    t.after(() => child.kill('SIGKILL'));
    const exited = new Promise((done) => child.once('exit', () => done()));
    child.stdin.end(USER_EVENT);
    if (extra.FAKE_AGY_DELAY_MS) await new Promise((done) => child.stdout.once('data', () => done()));
    else await until(() => linesOf(record, 'bodies').length === 2);
    child.kill('SIGINT');
    await exited;
    assert.deepEqual(linesOf(record, 'bodies').map(({ state }) => state), ['started', 'complete'], JSON.stringify(extra));
    assert.deepEqual(linesOf(record, 'calls').filter(({ kind }) => kind !== 'signal'), [], 'the stopped run answers no prompt');
  }
});

test('a launch that is refused before the prompt leaves one start and no prompt', { skip: process.platform === 'win32' }, async (t) => {
  const { child, record, exited } = await startWaiting(t);
  child.kill('SIGINT');
  await exited;
  assert.deepEqual(linesOf(record, 'starts').map((start) => start.pid), [child.pid]);
  assert.deepEqual(linesOf(record, 'bodies'), []);
});

test('a run that is killed in the middle of its prompt still shows that text reached it', { skip: process.platform === 'win32' }, async (t) => {
  const { child, record, exited } = await startWaiting(t);
  child.stdin.write('{"event":"user"');
  await until(() => linesOf(record, 'bodies').length > 0);
  child.kill('SIGKILL');
  await exited;
  assert.deepEqual(linesOf(record, 'bodies'), [{ pid: child.pid, state: 'started' }]);
});
