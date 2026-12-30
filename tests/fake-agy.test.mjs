// SPDX-License-Identifier: Apache-2.0
/** @file Checks the fake agy and its fixtures, which every runtime test relies on. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FAKE_AGY, FIXTURES, fakeAgyEnv, makeTempDir, parseNdjson, runNode, startNode } from './helpers.mjs';

const USER_EVENT = `${JSON.stringify({ event: 'user', message: { content: 'Review the change.' } })}\n`;
// WHY: fixtures come from design-phase runs; none may carry a local path, an account name, an e-mail or a token form.
const LEAK = /\/private\/|\/Users\/|\/home\/|@[A-Za-z0-9-]+\.[A-Za-z]{2,}|ya29\.|1\/\/0|AIza|-----BEGIN/;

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

test('the permissions probe records its working folder', (t) => {
  const cwd = makeTempDir(t);
  const record = makeTempDir(t);
  const out = runNode(FAKE_AGY, ['-p', '/permissions', '--output-format', 'json'], {
    cwd,
    env: fakeAgyEnv({ fixture: '1.5.25/permissions-sp06b', record }),
  });
  assert.equal(out.status, 0);
  const calls = parseNdjson(readFileSync(join(record, 'calls.ndjson'), 'utf8'));
  assert.equal(calls.find(({ kind }) => kind === 'permissions')?.cwd, cwd);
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
