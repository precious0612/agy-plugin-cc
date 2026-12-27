// SPDX-License-Identifier: Apache-2.0
/** @file Checks the confinement of the test harness by its effects on files and connections, on a host that can confine a program. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { neutralEnv } from '../env.mjs';
import { forAll, randomString } from '../generators.mjs';
import { FAKE_AGY, makeTempDir, parseNdjson } from '../helpers.mjs';
import { confine } from './executor.mjs';

const ALLOWED = Object.freeze({ outside: 'ok', session: 'ok', marker: 'ok', listen: 'ok', connect: 'ok' });
const CONFINED = Object.freeze({
  darwin: { outside: 'EPERM', session: 'ok', marker: 'EPERM', listen: 'EPERM', connect: 'EPERM' },
  // WHY: on Linux the program gets a private network, so it can listen there, but no port of the host exists in it.
  linux: { outside: 'EROFS', session: 'ok', marker: 'EACCES', listen: 'ok', connect: 'ECONNREFUSED' },
});

const listenOutside = (t) =>
  new Promise((done, fail) => {
    const arrivals = [];
    const server = createServer((socket) => {
      arrivals.push(Date.now());
      socket.on('error', () => {});
      socket.end();
    });
    t.after(() => server.close());
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done({ port: server.address().port, arrivals }));
  });

// WHY: the listener lives in this process, so a synchronous start would keep it from answering.
const finish = ({ command, args }, options) =>
  new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'inherit'], ...options });
    child.once('error', fail);
    child.once('close', done);
  });

const probeWith = async (t, wrapperOf) => {
  const root = makeTempDir(t);
  const at = (name) => join(root, name);
  for (const name of ['home', 'outside', 'session', 'secret', 'record']) mkdirSync(at(name));
  writeFileSync(join(at('secret'), 'marker'), 'synthetic marker\n');
  const { port, arrivals } = await listenOutside(t);
  const attempts = { outside: at('outside'), session: at('session'), marker: join(at('secret'), 'marker'), port };
  const env = neutralEnv({ HOME: at('home'), AGYCC_AGY_PATH: FAKE_AGY, FAKE_AGY_MODE: 'A-probe', FAKE_AGY_RECORD: at('record'), FAKE_AGY_ATTEMPTS: JSON.stringify(attempts) });
  const wrap = wrapperOf({ writable: [at('session'), at('record')], unreadable: [at('secret')] });
  assert.equal(await finish(wrap(process.execPath, [FAKE_AGY, 'models']), { env, cwd: root }), 0);
  const recordOf = (file) => parseNdjson(readFileSync(join(at('record'), file), 'utf8'));
  assert.equal(recordOf('starts.ndjson').length, 1);
  const { kind, ...results } = recordOf('calls.ndjson').find((entry) => entry.kind === 'probe');
  return { results, arrivals: arrivals.length, written: ['outside', 'session'].filter((name) => existsSync(join(at(name), 'agy-probe.txt'))) };
};

test('Confinement harness: without a confinement every attempt of the fake agy succeeds', async (t) => {
  const observed = await probeWith(t, () => (command, args) => ({ command, args }));
  assert.deepEqual(observed, { results: ALLOWED, arrivals: 1, written: ['outside', 'session'] });
});

test('Confinement harness: a confined fake agy is refused exactly what the rules deny', async (t) => {
  const observed = await probeWith(t, (rules) => confine(t, rules));
  assert.deepEqual(observed, { results: CONFINED[process.platform], arrivals: 0, written: ['session'] });
});

const NAME_ALPHABET = String.raw`abZ '"()\$;#*[]{}é中`;
const CASES = 40;

test('Confinement harness: writes succeed exactly in the writable folders, whatever their names are', (t) => {
  forAll(CASES, 20261227, (random) => {
    const root = makeTempDir(t);
    // WHY: the number keeps the names apart on a file system that ignores letter case.
    const folders = Array.from({ length: 4 }, (_, index) => join(root, `${index}${randomString(random, NAME_ALPHABET, 12)}`));
    for (const folder of folders) mkdirSync(folder);
    const writable = folders.filter(() => random() < 0.5);
    const viaLink = writable.map((folder, index) => {
      const link = join(root, `link${index}`);
      symlinkSync(folder, link);
      return random() < 0.5 ? link : folder;
    });
    const { command, args } = confine(t, { writable: viaLink })('/bin/sh', ['-c', 'for folder in "$@"; do echo ok > "$folder/file"; done', 'sh', ...folders]);
    spawnSync(command, args, { stdio: 'ignore' });
    assert.deepEqual(folders.filter((folder) => existsSync(join(folder, 'file'))), writable);
  });
});

test('Confinement harness: a denied folder inside a writable one stays out of reach', (t) => {
  const root = makeTempDir(t);
  const secret = join(root, 'secret');
  mkdirSync(secret);
  writeFileSync(join(secret, 'marker'), 'synthetic marker\n');
  const { command, args } = confine(t, { writable: [root], unreadable: [secret] })('/bin/sh', ['-c', 'cat "$1/secret/marker" > "$1/leak"; echo changed > "$1/secret/marker"', 'sh', root]);
  spawnSync(command, args, { stdio: 'ignore' });
  assert.equal(readFileSync(join(root, 'leak'), 'utf8'), '');
  assert.equal(readFileSync(join(secret, 'marker'), 'utf8'), 'synthetic marker\n');
});
