// SPDX-License-Identifier: Apache-2.0
/** @file Checks the plugin's own confinement and its self-check on a host that enforces them. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { LIMITS, confine, guardedPath, storedPath } from '../../plugins/agy/scripts/lib/confine.mjs';
import { checkConfinement } from '../../plugins/agy/scripts/lib/confine-check.mjs';
import { forAll, randomString } from '../generators.mjs';
import { makeTempDir } from '../helpers.mjs';
import { SECRET, describeTree, finish, listenOutside, runConfined, stage } from './stage.mjs';

const HOLDS = { darwin: { ok: true, provider: 'sandbox-exec', limits: [LIMITS.PROCESS_ENVIRONMENTS] }, linux: { ok: true, provider: 'bubblewrap', limits: [] } }[process.platform];
const LINUX_ONLY = { skip: process.platform !== 'linux' && 'only the confinement of Linux has a system-call filter' };
const NONE = Object.freeze({ read: [], write: [], keep: [], deny: [], network: false, services: [] });
const nativeWith = (reserved) => (rules, program) => confine(rules, program, reserved);
const shell = (script, cwd, ...args) => ({ command: '/bin/sh', args: ['-c', script, 'sh', ...args], cwd });

test('Confinement check: the rules of agy and of the executor hold on this host', async (t) => {
  const place = stage(t);
  assert.deepEqual(await checkConfinement(nativeWith(place.reserved), place.executor, makeTempDir(t)), { ...HOLDS, localServices: false });
  assert.deepEqual(await checkConfinement(nativeWith(place.reserved), place.agy, makeTempDir(t)), { ...HOLDS, localServices: true });
});

test('Confinement check: the check fails as soon as one deny rule is missing', async (t) => {
  const answerFor = async (deny) => {
    const folder = makeTempDir(t);
    return checkConfinement(nativeWith([]), { ...NONE, read: [folder], deny: deny ? [{ path: join(folder, 'outside'), kind: 'folder' }] : [] }, folder);
  };
  const blind = (lost) => (rules, program) => confine({ ...rules, [lost]: [] }, program, []);
  for (const lost of ['keep', 'deny']) {
    const answer = await checkConfinement(blind(lost), NONE, makeTempDir(t));
    assert.equal(answer.ok, false, lost);
    assert.match(answer.reason, lost === 'keep' ? /changed a protected path/ : /changed a protected path|read a file outside its view/, lost);
  }
  assert.deepEqual(await answerFor(true), { ...HOLDS, localServices: false });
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

test('Confinement check: a start without the system-call filter is found, and a filter that arrives cut off starts nothing', LINUX_ONLY, async (t) => {
  const place = stage(t);
  const answerWith = (change) => checkConfinement((rules, program) => change(confine(rules, program, place.reserved)), place.executor, makeTempDir(t));
  const unfiltered = await answerWith((line) => ({ ...line, args: line.args.filter((arg, index) => arg !== '--add-seccomp-fd' && line.args[index - 1] !== '--add-seccomp-fd') }));
  assert.equal(unfiltered.reason, 'the system-call filter is not active');
  const INSTRUCTION = 8;
  for (const partOf of [() => 0, () => INSTRUCTION, () => 100, (length) => length - INSTRUCTION]) {
    const cut = await answerWith((line) => ({ ...line, filter: line.filter.subarray(0, partOf(line.filter.length)) }));
    assert.match(cut.reason ?? 'accepted', /^the check did not run to its end/, `${partOf}`);
  }
});

test('Confinement: exotic sockets, the key ring and io_uring are out of reach, and usual sockets work', LINUX_ONLY, async (t) => {
  const place = stage(t);
  const calls = { x64: { keyctl: 250, io_uring_setup: 425, second_socket: 0x40000000 + 41 }, arm64: { keyctl: 219, io_uring_setup: 425 } }[process.arch];
  const script = String.raw`
    use Socket;
    for my $family (1, 2, 10, 16, 17, 38, 40) { my $type = $family == 38 ? 5 : $family == 16 || $family == 17 ? 3 : 1; print "family $family ", (socket(my $s, $family, $type, 0) ? "ok" : $! + 0), "\n"; }
    for my $call (@ARGV) { my ($name, $number) = split /=/, $call; $! = 0; my $r = syscall($number + 0, $name eq "second_socket" ? 40 : 0, -3, 0, 0, 0); print "$name ", ($r >= 0 ? "ok" : $! + 0), "\n"; }
    opendir(my $d, "/proc/self/fd"); print "descriptors ", join(",", "none", sort grep { $_ > 2 && $_ != fileno($d) && readlink("/proc/self/fd/$_") ne "/dev/null" } grep { /^[0-9]+$/ } readdir $d), "\n";`;
  const program = { command: '/usr/bin/perl', args: ['-e', script, ...Object.entries(calls).map(([name, number]) => `${name}=${number}`)], cwd: place.work };
  const linesOf = ({ stdout }) => Object.fromEntries(stdout.trim().split('\n').map((line) => [line.slice(0, line.lastIndexOf(' ')), line.slice(line.lastIndexOf(' ') + 1)]));
  assert.equal(linesOf(await finish(program)).keyctl, 'ok', 'without a confinement the key ring answers');
  for (const kind of ['executor', 'agy']) {
    const run = await runConfined(place[kind], program, place.reserved);
    const { descriptors, ...answers } = linesOf(run);
    const refused = Object.fromEntries(Object.keys(calls).map((name) => [name, '38']));
    assert.deepEqual(answers, { 'family 1': 'ok', 'family 2': 'ok', 'family 10': 'ok', 'family 16': 'ok', 'family 17': '97', 'family 38': '97', 'family 40': '97', ...refused }, `${kind}: ${run.stderr}`);
    assert.equal(descriptors, 'none', `${kind}: every further descriptor is an empty device`);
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

// WHY: exchanging two folders in one step is a call of its own in both kernels, and no usual tool offers it.
const SWAP_CALL = { 'darwin-arm64': [488, -2], 'darwin-x64': [488, -2], 'linux-x64': [316, -100], 'linux-arm64': [276, -100] }[`${process.platform}-${process.arch}`];
const SWAP = `perl -e '($call, $here, $one, $two) = @ARGV; syscall($call + 0, $here + 0, $one, $here + 0, $two, 2)' -- ${SWAP_CALL.join(' ')} deep fresh`;

test('Confinement: the exchange of two folders works without a confinement, so its refusal means something', async (t) => {
  const root = makeTempDir(t);
  for (const name of ['deep', 'fresh']) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'name'), name);
  }
  await finish(shell(SWAP, root));
  assert.equal(readFileSync(join(root, 'deep', 'name'), 'utf8'), 'fresh');
});

test('Confinement: a guarded path keeps its protection when the program moves its parents, uses links or another letter case', async (t) => {
  const place = stage(t);
  for (const name of ['deep/kept', 'deep/secret']) mkdirSync(join(place.work, name), { recursive: true });
  writeFileSync(join(place.work, 'deep', 'kept', 'settings'), 'original\n');
  writeFileSync(join(place.work, 'deep', 'secret', 'credential'), `${SECRET}\n`);
  const rules = {
    ...place.executor,
    keep: [guardedPath(join(place.work, 'deep', 'kept'))],
    deny: [...place.executor.deny, guardedPath(join(place.work, 'deep', 'secret'))],
  };
  const before = describeTree(join(place.work, 'deep'));
  const script = `
    cat deep/secret/credential DEEP/SECRET/CREDENTIAL > leak-1
    mv deep moved; cat moved/secret/credential > leak-2; mv moved deep
    mv deep/secret deep/other; cat deep/other/credential > leak-3
    ln -s deep/secret/credential soft; cat soft > leak-4
    ln deep/secret/credential hard; cat hard > leak-5
    echo x > deep/kept/settings; echo x > DEEP/KEPT/SETTINGS; rm -rf deep/kept; mv deep/kept deep/away; echo x > deep/kept/new
    ln deep/kept/settings second && echo x > second
    cp -c deep/secret/credential cloned; cat cloned > leak-6
    mkdir -p fresh/kept fresh/secret; echo forged > fresh/kept/settings
    ${SWAP}
    mv deep gone; mkdir -p deep/kept deep/secret; echo forged > deep/kept/settings
    cat deep/kept/settings > readable; echo tried`;
  const run = await runConfined(rules, shell(script, place.work), place.reserved);
  assert.equal(run.stdout, 'tried\n', run.stderr);
  assert.equal(readFileSync(join(place.work, 'readable'), 'utf8'), 'original\n');
  for (const name of [1, 2, 3, 4, 5, 6]) assert.equal(existsSync(join(place.work, `leak-${name}`)) ? readFileSync(join(place.work, `leak-${name}`), 'utf8') : '', '', `leak-${name}`);
  assert.deepEqual(describeTree(join(place.work, 'deep')), before);
});

test('Confinement: the program cannot replace its own work folder by a link', async (t) => {
  const place = stage(t);
  const run = await runConfined(place.executor, shell('cd /; rm -rf "$1"; rmdir "$1"; mv "$1" "$1-old"; ln -s "$2" "$1"; echo tried', place.work, place.work, place.state), place.reserved);
  assert.equal(run.stdout, 'tried\n', run.stderr);
  assert.equal(storedPath(place.work), place.work);
});

test('Confinement: a guarded path under another letter case is protected, and a grant through a link opens the real folder only', async (t) => {
  const place = stage(t);
  const secret = join(place.work, 'Secret');
  mkdirSync(secret);
  writeFileSync(join(secret, 'credential'), `${SECRET}\n`);
  symlinkSync(place.view, join(place.root, 'link'));
  const spelled = existsSync(join(place.work, 'secret')) ? join(place.work, 'secret') : secret;
  const rules = { ...place.executor, read: [...place.executor.read, storedPath(join(place.root, 'link'))], deny: [guardedPath(spelled)] };
  const run = await runConfined(rules, shell('cat Secret/credential > leak; cat "$1/input.txt" > view; echo tried', place.work, place.view), place.reserved);
  assert.equal(run.stdout, 'tried\n', run.stderr);
  assert.deepEqual(['leak', 'view'].map((name) => readFileSync(join(place.work, name), 'utf8')), ['', 'approved input\n']);
});

test('Confinement: a program outside every grant does not start', async (t) => {
  const place = stage(t);
  const tool = join(place.home, 'tool');
  // WHY: on some Linux systems the small tools are one program that depends on its name, so a copy under another name does not work.
  copyFileSync(process.platform === 'darwin' ? '/bin/echo' : '/usr/bin/perl', tool);
  chmodSync(tool, 0o755);
  const start = shell(process.platform === 'darwin' ? '"$1" started; echo tried' : `"$1" -e 'print "started\n"'; echo tried`, place.work, tool);
  assert.equal((await finish(start)).stdout, 'started\ntried\n');
  for (const kind of ['executor', 'agy']) assert.equal((await runConfined(place[kind], start, place.reserved)).stdout, 'tried\n', kind);
});

test('Confinement: without a network the program reaches no address of this machine', async (t) => {
  const host = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === 'IPv4' && !internal)?.address;
  assert.ok(host, 'this host has an address besides loopback');
  const { port, arrivals } = await listenOutside(t, { host });
  const script = 'const s = require("node:net").connect(Number(process.argv[1]), process.argv[2]); s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(3)); setTimeout(() => process.exit(4), 3000);';
  const place = stage(t);
  const program = { command: process.execPath, args: ['-e', script, String(port), host], cwd: place.work };
  assert.equal((await finish(program)).code, 0);
  assert.notEqual((await runConfined(place.executor, program, place.reserved)).code, 0);
  assert.equal(arrivals(), 1);
});

test('Confinement: the program cannot start a job through the system start service', { skip: process.platform !== 'darwin' && 'only macOS has this service; on Linux its socket is not visible' }, async (t) => {
  const label = `agy-plugin-test.${process.pid}`;
  const launchctl = (...args) => spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
  const labels = ['outside', 'inside'].map((name) => `${label}.${name}`);
  t.after(() => labels.forEach((name) => launchctl('remove', name)));
  const submit = (name) => shell('/bin/launchctl submit -l "$1" -- /usr/bin/true; echo tried', '/', name);
  await finish(submit(labels[0]));
  assert.equal(launchctl('list', labels[0]).status, 0, 'without a confinement the service accepts the job');
  const place = stage(t);
  const run = await runConfined(place.agy, { ...submit(labels[1]), cwd: place.work }, place.reserved);
  assert.equal(run.stdout, 'tried\n', run.stderr);
  assert.notEqual(launchctl('list', labels[1]).status, 0);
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
