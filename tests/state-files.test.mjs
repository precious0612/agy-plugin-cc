// SPDX-License-Identifier: Apache-2.0
/** @file Checks how single record files are created and read: one creator among many, whole content, and no reader that follows a link or waits. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createExclusive, createLinked, readChecked } from '../plugins/agy/scripts/lib/state.mjs';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';
import { failing, withDisk } from './records-stage.mjs';

const POSIX = process.platform !== 'win32';
const STATE_URL = pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'state.mjs')).href;

const outputOf = (source, args) => new Promise((done) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.on('data', (chunk) => { text += chunk; });
  child.on('close', () => done(text));
});

test('among ten programs exactly one creates a record, and no temporary file stays', async (t) => {
  const dir = makeTempDir(t);
  const path = join(dir, 'record.json');
  const source = `import { createExclusive } from '${STATE_URL}'; process.stdout.write(String(createExclusive(process.argv[1], { writer: process.pid })));`;
  const answers = await Promise.all(Array.from({ length: 10 }, () => outputOf(source, [path])));
  assert.deepEqual(answers.sort(), [...Array.from({ length: 9 }, () => 'false'), 'true']);
  assert.ok(Number.isInteger(JSON.parse(readFileSync(path, 'utf8')).writer));
  assert.deepEqual(readdirSync(dir), ['record.json']);
});

test('on a disk without hard links a plain create still admits one writer, and a record that must appear whole is refused', (t) => {
  const dir = makeTempDir(t);
  const path = join(dir, 'record.json');
  withDisk('linkSync', failing('EPERM'), () => {
    assert.deepEqual([createExclusive(path, { first: true }), createExclusive(path, { first: false })], [true, false]);
    assert.throws(() => createLinked(join(dir, 'other.json'), {}), { code: 'EPERM' });
  });
  assert.equal(createLinked(path, { first: false }), false);
  // A content that cannot be written is no missing link, so nothing else is tried.
  for (const create of [createExclusive, createLinked]) assert.throws(() => withDisk('writeFileSync', failing('ENOSPC'), () => create(join(dir, 'full.json'), {})), { code: 'ENOSPC' });
  assert.deepEqual([JSON.parse(readFileSync(path, 'utf8')), readdirSync(dir)], [{ first: true }, ['record.json']]);
});

test('a torn read is tried once more, and one that stays torn is invalid, never empty', (t) => {
  const path = join(makeTempDir(t), 'record.json');
  writeFileSync(path, '{"state":"done"}');
  let reads = 0;
  const tornFirst = (call) => { reads += 1; return reads === 1 ? '{"state":"do' : call(); };
  assert.deepEqual(withDisk('readFileSync', tornFirst, () => readChecked(path, { maxBytes: 1024 })), { status: 'valid', value: { state: 'done' }, problem: null });
  assert.deepEqual(withDisk('readFileSync', () => '{"state":"do', () => readChecked(path, { maxBytes: 1024 })), { status: 'invalid', value: null, problem: 'parse' });
});

test('a checked read refuses links, folders, pipes, large files and other forms, and tells a missing record apart', { skip: !POSIX }, (t) => {
  const dir = makeTempDir(t);
  const at = (name) => join(dir, name);
  writeFileSync(at('ok'), '{"state":"queued"}');
  writeFileSync(at('big'), JSON.stringify({ pad: 'x'.repeat(2048) }));
  symlinkSync(at('ok'), at('link'));
  mkdirSync(at('folder'));
  assert.equal(spawnSync('mkfifo', [at('pipe')]).status, 0);
  const limits = { maxBytes: 1024, validate: (value) => typeof value.state === 'string' };
  assert.deepEqual(readChecked(at('missing'), limits), { status: 'absent', value: null, problem: null });
  assert.equal(readChecked(at('ok'), limits).status, 'valid');
  for (const [name, problem] of [['link', 'link'], ['folder', 'not_regular'], ['pipe', 'not_regular'], ['big', 'size']]) assert.equal(readChecked(at(name), limits).problem, problem, name);
  assert.equal(readChecked(at('big'), { ...limits, maxBytes: 4096 }).problem, 'schema');
  assert.equal(readChecked(at('ok'), { ...limits, maxBytes: 18 }).status, 'valid', 'a file of exactly the size that is allowed');
  // A disk that does not open or read a file says nothing about its content.
  for (const [name, code] of [['openSync', 'EMFILE'], ['openSync', 'EIO'], ['readFileSync', 'EIO']]) assert.equal(withDisk(name, failing(code), () => readChecked(at('ok'), limits)).problem, 'open', `${name} ${code}`);
  if (process.getuid() !== 0) assert.equal(readChecked('/etc/hosts', { maxBytes: 1 << 20 }).problem, 'owner');
});
