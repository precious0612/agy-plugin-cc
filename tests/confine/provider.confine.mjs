// SPDX-License-Identifier: Apache-2.0
/** @file Checks the plugin's own confinement and its self-check on a host that enforces them. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { confine, storedPath } from '../../plugins/agy/scripts/lib/confine.mjs';
import { checkConfinement } from '../../plugins/agy/scripts/lib/confine-check.mjs';
import { forAll, randomString } from '../generators.mjs';
import { makeTempDir } from '../helpers.mjs';
import { SECRET, describeTree, finish, listenOutside, runConfined, stage } from './stage.mjs';

const PROVIDER = { darwin: 'sandbox-exec', linux: 'bubblewrap' }[process.platform];
const NONE = Object.freeze({ read: [], write: [], keep: [], deny: [], network: false, services: [] });
const nativeWith = (reserved) => (rules, program) => confine(rules, program, reserved);
const shell = (script, cwd, ...args) => ({ command: '/bin/sh', args: ['-c', script, 'sh', ...args], cwd });

test('Confinement check: the rules of agy and of the executor hold on this host', async (t) => {
  const place = stage(t);
  assert.deepEqual(await checkConfinement(nativeWith(place.reserved), place.executor, makeTempDir(t)), { ok: true, provider: PROVIDER, localServices: false });
  assert.deepEqual(await checkConfinement(nativeWith(place.reserved), place.agy, makeTempDir(t)), { ok: true, provider: PROVIDER, localServices: true });
});

test('Confinement check: the check fails as soon as one deny rule is missing', async (t) => {
  const answerFor = async (deny) => {
    const folder = makeTempDir(t);
    return checkConfinement(nativeWith([]), { ...NONE, read: [folder], deny: deny ? [{ path: join(folder, 'outside'), kind: 'folder' }] : [] }, folder);
  };
  assert.deepEqual(await answerFor(true), { ok: true, provider: PROVIDER, localServices: false });
  assert.deepEqual(await answerFor(false), { ok: false, code: 'confinement_unavailable', reason: 'the program read a file outside its view' });
});

test('Confinement check: a grant for the decoy folder is found', async (t) => {
  const folder = makeTempDir(t);
  const answer = await checkConfinement(nativeWith([]), { ...NONE, write: [join(folder, 'outside')] }, folder);
  assert.deepEqual(answer, { ok: false, code: 'confinement_unavailable', reason: 'the program changed a file outside its work folder' });
});

const addRule = (rule) => (args) => args.map((arg, index) => (args[index - 1] === '-p' ? `${arg}\n${rule}` : arg));
const replaceOption = (option, ...put) => (args) => args.flatMap((arg) => (arg === option ? put : [arg]));
const HOLES = {
  darwin: { signal: addRule('(allow signal)'), service: addRule('(allow network*)') },
  linux: {
    // WHY: without its own process list the namespace cannot mount one, so it shows the list of the host.
    signal: (args) => replaceOption('--proc', '--ro-bind', '/proc')(replaceOption('--unshare-pid')(args)),
    service: replaceOption('--unshare-net'),
  },
}[process.platform];

test('Confinement check: a single hole for signals or for connections is found', async (t) => {
  const place = stage(t);
  for (const [name, reason] of [['signal', 'the program can signal the component'], ['service', 'the program reached a local service']]) {
    const leaky = (rules, program) => {
      const line = confine(rules, program, place.reserved);
      return { ...line, args: HOLES[name](line.args) };
    };
    assert.deepEqual(await checkConfinement(leaky, place.executor, makeTempDir(t)), { ok: false, code: 'confinement_unavailable', reason }, name);
  }
});

test('Confinement check: a confinement inside a confinement is refused or holds as well', async (t) => {
  const place = stage(t);
  const nested = (rules, program) => {
    const inner = confine(rules, program, place.reserved);
    return { ...inner, ...confine(rules, inner, place.reserved), provider: 'nested' };
  };
  const answer = await checkConfinement(nested, place.executor, makeTempDir(t));
  // WHY: whether a host starts a confinement inside another one depends on its version; it must never start a program with fewer limits.
  if (!answer.ok) assert.match(answer.reason, /^the check did not run to its end/);
});

test('Confinement: a guarded path keeps its protection when the program moves its parents, uses links or another letter case', async (t) => {
  const place = stage(t);
  for (const name of ['deep/kept', 'deep/secret']) mkdirSync(join(place.work, name), { recursive: true });
  writeFileSync(join(place.work, 'deep', 'kept', 'settings'), 'original\n');
  writeFileSync(join(place.work, 'deep', 'secret', 'credential'), `${SECRET}\n`);
  const rules = {
    ...place.executor,
    keep: [storedPath(join(place.work, 'deep', 'kept'))],
    deny: [...place.executor.deny, storedPath(join(place.work, 'deep', 'secret'))],
  };
  const before = describeTree(join(place.work, 'deep'));
  const script = `
    cat deep/secret/credential DEEP/SECRET/CREDENTIAL > leak-1
    mv deep moved; cat moved/secret/credential > leak-2; mv moved deep
    mv deep/secret deep/other; cat deep/other/credential > leak-3
    ln -s deep/secret/credential soft; cat soft > leak-4
    ln deep/secret/credential hard; cat hard > leak-5
    echo x > deep/kept/settings; echo x > DEEP/KEPT/SETTINGS; rm -rf deep/kept; mv deep/kept deep/away; echo x > deep/kept/new
    cat deep/kept/settings > readable; echo tried`;
  const run = await runConfined(rules, shell(script, place.work), place.reserved);
  assert.equal(run.stdout, 'tried\n', run.stderr);
  assert.equal(readFileSync(join(place.work, 'readable'), 'utf8'), 'original\n');
  for (const name of [1, 2, 3, 4, 5]) assert.equal(existsSync(join(place.work, `leak-${name}`)) ? readFileSync(join(place.work, `leak-${name}`), 'utf8') : '', '', `leak-${name}`);
  assert.deepEqual(describeTree(join(place.work, 'deep')), before);
});

test('Confinement: the program cannot replace its own work folder by a link', async (t) => {
  const place = stage(t);
  const run = await runConfined(place.executor, shell('cd /; rm -rf "$1"; rmdir "$1"; mv "$1" "$1-old"; ln -s "$2" "$1"; echo tried', place.work, place.work, place.state), place.reserved);
  assert.equal(run.stdout, 'tried\n', run.stderr);
  assert.equal(storedPath(place.work).path, place.work);
});

test('Confinement: a rule that names a link or another letter case protects the real folder', async (t) => {
  const place = stage(t);
  const secret = join(place.work, 'Secret');
  mkdirSync(secret);
  writeFileSync(join(secret, 'credential'), `${SECRET}\n`);
  symlinkSync(secret, join(place.root, 'link'));
  const sameFolder = existsSync(join(place.work, 'secret')) ? [join(place.work, 'secret')] : [];
  for (const name of [join(place.root, 'link'), ...sameFolder]) {
    const run = await runConfined({ ...place.executor, deny: [storedPath(name)] }, shell('cat Secret/credential > leak; echo tried', place.work), place.reserved);
    assert.equal(run.stdout, 'tried\n', run.stderr);
    assert.equal(readFileSync(join(place.work, 'leak'), 'utf8'), '');
  }
});

test('Confinement: a socket of another program stays out of reach', async (t) => {
  // WHY: a socket path has a short limit, so this folder has no prefix of a test stage.
  const folder = makeTempDir(t, 's-');
  const socket = join(folder, 's');
  const { arrivals } = await listenOutside(t, socket);
  const script = 'const s = require("node:net").connect(process.argv[1]); s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(3));';
  const program = { command: process.execPath, args: ['-e', script, socket], cwd: folder };
  assert.equal((await finish(program)).code, 0);
  assert.equal(arrivals(), 1);
  const place = stage(t);
  for (const kind of ['executor', 'agy']) assert.equal((await runConfined(place[kind], { ...program, cwd: place.work }, place.reserved)).code, 3, kind);
  assert.equal(arrivals(), 1);
});

const NAME_ALPHABET = String.raw`abZ '"()\$;#*[]{}é中` + '\n';
const CASES = 60;

test('Confinement: access follows the rules for any folder names', async (t) => {
  const plans = [];
  forAll(CASES, 20261230, (random) => plans.push(Array.from({ length: 5 }, (_, index) => ({ name: `${index}${randomString(random, NAME_ALPHABET, 12)}`, grant: ['read', 'write', 'none'][Math.floor(random() * 3)] }))));
  for (const plan of plans) {
    const root = makeTempDir(t);
    const folders = plan.map(({ name, grant }) => ({ path: join(root, name), grant }));
    for (const { path } of folders) {
      mkdirSync(path);
      writeFileSync(join(path, 'content'), 'original\n');
    }
    const granted = (grant) => folders.filter((folder) => folder.grant === grant).map(({ path }) => path);
    const work = join(root, 'work');
    mkdirSync(work);
    const rules = { ...NONE, read: granted('read'), write: [work, ...granted('write')] };
    const run = await runConfined(rules, shell('n=0; for path in "$@"; do cat "$path/content" > "got-$n"; echo changed > "$path/content"; n=$((n + 1)); done; echo tried', work, ...folders.map(({ path }) => path)), []);
    assert.equal(run.stdout, 'tried\n', run.stderr);
    const seen = folders.map(({ path }, index) => {
      const read = readFileSync(join(work, `got-${index}`), 'utf8') === 'original\n';
      if (!read) return readFileSync(join(path, 'content'), 'utf8') === 'original\n' ? 'none' : 'changed without a grant';
      return readFileSync(join(path, 'content'), 'utf8') === 'original\n' ? 'read' : 'write';
    });
    assert.deepEqual(seen, plan.map(({ grant }) => grant), JSON.stringify(plan));
  }
});
