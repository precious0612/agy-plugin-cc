// SPDX-License-Identifier: Apache-2.0
/** @file Checks that the confinement rules mean the same on macOS and on Linux, and that rules which grant too much are refused. */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LIMITS, confine, guardedPath, storedPath } from '../plugins/agy/scripts/lib/confine.mjs';
import { agyRules, executorRules, isWithin } from '../plugins/agy/scripts/lib/confine-rules.mjs';
import { seccompFilter } from '../plugins/agy/scripts/lib/confine-seccomp.mjs';
import { forAll, randomString } from './generators.mjs';
import { makeTempDir } from './helpers.mjs';

const RESERVED = ['/home/caller', '/data/agy'];
const STATE = '/data/agy/state';
const PROGRAM = Object.freeze({ command: '/bin/sh', args: ['-c', 'true'], cwd: '/usr/share/start', env: {} });
const START = '/usr/share/start';
const PRESENT = { exists: () => true, arch: 'x64' };
const NONE = Object.freeze({ read: [], write: [], keep: [], deny: [], network: false, services: [] });

// WHY: the program needs a working folder inside a grant; this one adds no access, because the system folders are readable anyway.
const withStart = (rules) => ({ ...rules, read: [START, ...rules.read] });

const lineOf = (rules, platform, program = PROGRAM, reserved = RESERVED) => {
  const line = confine(program === PROGRAM ? withStart(rules) : rules, program, reserved, { platform, ...PRESENT });
  assert.equal(line.ok, true, line.reason);
  return line;
};

/**
 * Decides what the rules mean, independently of any platform: the reference for both builders.
 *
 * @param {object} rules - The confinement rules.
 * @param {string} path - An absolute path outside the system folders.
 * @returns {'none' | 'read' | 'write'} The access.
 */
const meaning = ({ read, write, keep, deny }, path) => {
  const under = (paths) => paths.some((folder) => isWithin(path, folder));
  if (under(deny.map((entry) => entry.path))) return 'none';
  if (under(write)) return under(keep.map((entry) => entry.path)) ? 'read' : 'write';
  return under(read) ? 'read' : 'none';
};

/**
 * Reads the access to a path out of a macOS profile: the last matching rule of each operation wins.
 *
 * @param {string[]} args - The arguments of sandbox-exec.
 * @param {string} path - The path.
 * @returns {'none' | 'read' | 'write'} The access.
 */
const seatbeltAccess = (args, path) => {
  const values = new Map(args.flatMap((arg, index) => (args[index - 1] === '-D' ? [[arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]] : [])));
  const lines = args[args.indexOf('-p') + 1].split('\n');
  const matches = (line) =>
    Array.from(line.matchAll(/\((subpath|literal) (?:"([^"]+)"|\(param "([A-Z0-9]+)"\))\)/g)).some(([, filter, text, name]) => {
      const target = text ?? values.get(name);
      return filter === 'literal' ? path === target : isWithin(path, target);
    });
  const last = (operation) => lines.filter((line) => line.split(/[ ()]/).includes(operation) && matches(line)).at(-1)?.startsWith('(allow') ?? false;
  if (!last('file-read*')) return 'none';
  return last('file-write*') ? 'write' : 'read';
};

/**
 * Reads the access to a path out of the mounts of bubblewrap: the last mount that covers the path wins.
 *
 * @param {string[]} args - The arguments of bubblewrap.
 * @param {string} path - The path.
 * @returns {'none' | 'read' | 'write'} The access.
 */
const bubblewrapAccess = (args, path) => {
  const options = args.slice(0, args.indexOf('--'));
  const mounts = options.flatMap((option, index) => {
    if (['--bind', '--ro-bind', '--ro-bind-try'].includes(option)) {
      const [source, target] = options.slice(index + 1, index + 3);
      if (source !== target) return [{ target, access: 'none' }];
      return [{ target, access: option === '--bind' ? 'write' : 'read' }];
    }
    return option === '--tmpfs' ? [{ target: options[index + 1], access: 'none' }] : [];
  });
  return mounts.findLast(({ target }) => isWithin(path, target))?.access ?? 'none';
};

const NAME_ALPHABET = String.raw`ab "'()\$;=#*é中` + '\n';
const nameFrom = (random) => `n${randomString(random, NAME_ALPHABET, 6)}`;
const pick = (random, values) => values[Math.floor(random() * values.length)];
const below = (random, folder) => `${folder}/${nameFrom(random)}`;

const randomRules = (random) => {
  const write = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, index) => `/data/agy/work/w${index}${nameFrom(random)}`);
  const read = Array.from({ length: Math.floor(random() * 3) }, (_, index) => `/srv/r${index}${nameFrom(random)}`);
  const guarded = (folders) => Array.from({ length: Math.floor(random() * 3) }, () => ({ path: below(random, pick(random, folders)), kind: 'folder' }));
  return { ...NONE, read, write, keep: guarded(write), deny: [{ path: STATE, kind: 'folder' }, ...guarded([...read, ...write])] };
};

const interestingPaths = (random, { read, write, keep, deny }) => {
  const named = [...read, ...write, ...[...keep, ...deny].map(({ path }) => path)];
  return [...named, ...named.map((path) => below(random, path)), ...named.map((path) => `${path}x`), '/home/caller/.ssh/id', '/data/agy', '/data/agy/work', '/srv'];
};

test('Confinement rules: both platforms grant exactly what the rules mean', () => {
  forAll(600, 20261228, (random) => {
    const rules = randomRules(random);
    const [mac, linux] = ['darwin', 'linux'].map((platform) => lineOf(rules, platform).args);
    for (const path of interestingPaths(random, rules)) {
      assert.deepEqual({ mac: seatbeltAccess(mac, path), linux: bubblewrapAccess(linux, path) }, { mac: meaning(rules, path), linux: meaning(rules, path) }, JSON.stringify({ rules, path }));
    }
  });
});

test('Confinement rules: macOS also protects single files', () => {
  forAll(200, 20261231, (random) => {
    const rules = randomRules(random);
    const files = { ...rules, ...Object.fromEntries(['keep', 'deny'].map((name) => [name, rules[name].map(({ path }) => ({ path, kind: 'file' }))])) };
    assert.deepEqual(lineOf(files, 'darwin').args, lineOf(rules, 'darwin').args);
  });
});

test('Confinement rules: no character of a path reaches the macOS profile', () => {
  const profileOf = (rules) => {
    const { args } = lineOf(rules, 'darwin');
    return args[args.indexOf('-p') + 1];
  };
  forAll(200, 20261229, (random) => {
    const rules = randomRules(random);
    const plain = (paths, prefix) => paths.map((_, index) => `${prefix}/p${index}`);
    const renamed = { ...rules, read: plain(rules.read, '/srv'), write: plain(rules.write, '/data/agy/work'), keep: rules.keep.map((entry) => ({ ...entry, path: '/data/agy/work/p0/k' })), deny: rules.deny.map((entry) => ({ ...entry, path: '/data/agy/state' })) };
    assert.equal(profileOf(rules), profileOf(renamed));
  });
});

test('Confinement rules: a guarded path stays in place, because no parent folder of it can be renamed on macOS', () => {
  const { args } = lineOf({ ...NONE, write: ['/srv/w'], keep: [{ path: '/srv/w/a/keep', kind: 'file' }], deny: [{ path: '/srv/w/b/deny', kind: 'folder' }] }, 'darwin');
  const lines = args[args.indexOf('-p') + 1].split('\n');
  const guards = ['(deny file-write-unlink (path-ancestors (param "KEEP0")))', '(deny file-write-unlink (path-ancestors (param "DENY0")))', '(deny file-write-unlink (literal (param "WRITE0")))'];
  assert.deepEqual(lines.slice(-3), guards);
});

test('Confinement rules: a grant that reaches too far is refused', () => {
  const cases = [
    [{ read: ['/'] }, /contains the home folder, the data root or the whole file system/],
    [{ read: ['/home'] }, /contains the home folder/],
    [{ write: ['/home/caller'] }, /contains the home folder/],
    [{ write: ['/data/agy'] }, /contains the home folder/],
    [{ write: ['/data'] }, /contains the home folder/],
    [{ write: [`${STATE}/tasks/t1`], deny: [{ path: STATE, kind: 'folder' }] }, /lies inside a denied folder/],
    [{ write: ['/srv/w'], read: ['/srv/w/view'] }, /read-only grant lies inside a writable folder/],
    [{ write: ['/srv/w'], read: ['/srv/w'] }, /read-only grant lies inside a writable folder/],
    [{ write: ['/srv/w', '/srv/w/a'] }, /a writable folder lies inside another one/],
    [{ write: ['/srv/w', '/srv/w'] }, /a writable folder lies inside another one/],
    ...['/home/caller', '/', '/home/caller/.ssh', '/srv/view/a', '/srv/w'].map((path) => [{ read: ['/srv/view'], write: ['/srv/w'], keep: [{ path, kind: 'folder' }] }, /a kept path lies outside every writable folder/]),
    ...['absent', 'link'].flatMap((kind) => [{ write: ['/srv/w'], keep: [{ path: '/srv/w/a', kind }] }, { write: ['/srv/w'], deny: [{ path: '/srv/w/a', kind }] }, { read: ['/srv/r'], deny: [{ path: '/srv/r/a', kind }] }].map((rules) => [rules, /a protected path inside a grant is missing, a link/])),
    ...[{ read: ['/System/Volumes/Data/Users/caller/project'] }, { write: ['/System/Volumes/Data/srv/w'] }, { read: ['/srv/r'], deny: [{ path: '/System/Volumes/Data/srv/r/secret', kind: 'folder' }] }].map((rules) => [rules, /the second name that macOS gives to its data volume/]),
    ...['srv/w', '/srv/../etc', '/srv/w/', '/srv//w', '/srv/w\0', ''].map((path) => [{ write: [path] }, /not absolute and normalized/]),
  ];
  for (const platform of ['darwin', 'linux']) {
    for (const [grants, reason] of cases) {
      const answer = confine(withStart({ ...NONE, ...grants, read: grants.read ?? [] }), PROGRAM, RESERVED, { platform, ...PRESENT });
      assert.deepEqual({ ok: answer.ok, code: answer.code }, { ok: false, code: 'confinement_unavailable' }, JSON.stringify(grants));
      assert.match(answer.reason, reason, JSON.stringify(grants));
      assert.doesNotMatch(answer.reason, /\/srv|\/home|\/data/, 'a refusal names no path');
    }
  }
});

test('Confinement rules: folders beside a reserved one or below it stay possible', () => {
  for (const platform of ['darwin', 'linux']) {
    lineOf({ ...NONE, read: ['/home/caller/.local/bin/agy', '/home/caller2'], write: ['/data/agy/work/t1', '/data/agy2'] }, platform);
  }
});

test('Confinement: an unknown platform, a missing tool, a foreign working folder and a missing environment are refused', () => {
  const reasonOf = (host, program = PROGRAM) => confine(withStart(NONE), program, RESERVED, host).reason;
  assert.match(reasonOf({ platform: 'win32', ...PRESENT }), /no confinement is known for the platform win32/);
  assert.match(reasonOf({ platform: 'darwin', exists: () => false }), /sandbox-exec is not installed/);
  assert.match(reasonOf({ platform: 'linux', exists: () => false }), /bubblewrap is not installed/);
  assert.match(reasonOf({ platform: 'linux', ...PRESENT, arch: 'riscv64' }), /no system-call filter is known for the processor riscv64/);
  assert.equal(confine(withStart(NONE), PROGRAM, RESERVED, { platform: 'darwin', ...PRESENT, arch: 'riscv64' }).filter, null, 'macOS needs no filter');
  for (const platform of ['darwin', 'linux']) {
    assert.match(reasonOf({ platform, ...PRESENT }, { ...PROGRAM, cwd: '/usr/share' }), /the working folder lies outside every grant/);
    assert.match(reasonOf({ platform, ...PRESENT }, { command: PROGRAM.command, args: PROGRAM.args, cwd: START }), /the program names no environment/);
  }
});

test('Confinement: Linux refuses to protect a single file inside a grant, and any path outside every grant needs no protection', () => {
  const answer = (rules, platform = 'linux') => confine(withStart({ ...NONE, ...rules }), PROGRAM, RESERVED, { platform, ...PRESENT });
  for (const rules of [{ write: ['/srv/w'], keep: [{ path: '/srv/w/a', kind: 'file' }] }, { read: ['/srv/r'], deny: [{ path: '/srv/r/a', kind: 'file' }] }]) {
    assert.match(answer(rules).reason, /a kind that this system cannot protect/);
    assert.equal(answer(rules, 'darwin').ok, true);
  }
  for (const kind of ['file', 'folder', 'link', 'absent']) {
    const { ok, args } = answer({ deny: [{ path: '/elsewhere/secret', kind }] });
    assert.equal(ok, true, kind);
    assert.ok(!args.includes('/elsewhere/secret'));
  }
});

test('Confinement: Linux pins every folder between a writable folder and a guarded path, parents first', () => {
  const rules = { ...NONE, write: ['/srv/w', '/srv/x'], keep: [{ path: '/srv/w/a/b/keep', kind: 'folder' }], deny: [{ path: '/srv/w/a/c/deny', kind: 'folder' }, { path: '/srv/w/a/b/keep/inner/deny', kind: 'folder' }, { path: '/srv/x/top', kind: 'folder' }] };
  const { args } = lineOf(rules, 'linux');
  const mounted = args.flatMap((arg, index) => (['--bind', '--ro-bind', '--tmpfs'].includes(arg) && args[index + 1].startsWith('/srv/') ? [`${arg} ${args[index + 1]}`] : []));
  assert.deepEqual(mounted, [
    '--bind /srv/w', '--bind /srv/x',
    '--bind /srv/w/a', '--bind /srv/w/a/b', '--bind /srv/w/a/c', '--bind /srv/w/a/b/keep', '--bind /srv/w/a/b/keep/inner',
    '--ro-bind /srv/w/a/b/keep', '--tmpfs /srv/w/a/c/deny', '--tmpfs /srv/w/a/b/keep/inner/deny', '--tmpfs /srv/x/top',
  ]);
});

test('Confinement: the tool comes from a system folder and never from PATH', () => {
  const asked = [];
  for (const platform of ['darwin', 'linux']) confine(withStart(NONE), PROGRAM, RESERVED, { platform, exists: (path) => asked.push(path) < 0 });
  assert.deepEqual(asked, ['/usr/bin/sandbox-exec', '/usr/bin/bwrap', '/usr/local/bin/bwrap']);
});

const TASK = Object.freeze({ view: '/data/agy/work/t1/view', work: '/data/agy/work/t1/out', stateFolder: STATE });

test('Confinement rules: the command executor gets no network, no service, no home folder and no other task', () => {
  const rules = executorRules({ copy: '/data/agy/work/t1/copy', scratch: '/data/agy/work/t1/scratch', toolchain: ['/opt/tools'], stateFolder: STATE });
  assert.deepEqual([rules.read, rules.write], [['/opt/tools'], ['/data/agy/work/t1/copy', '/data/agy/work/t1/scratch']]);
  const [mac, linux] = ['darwin', 'linux'].map((platform) => lineOf(rules, platform).args);
  for (const path of ['/home/caller/.gemini/oauth', '/data/agy/work/t2/copy/file', `${STATE}/tasks/t1/journal`, '/usr/local/etc/secret', '/System/Volumes/Data/home/caller/x', '/Library/Keychains/x']) {
    assert.deepEqual([seatbeltAccess(mac, path), bubblewrapAccess(linux, path)], ['none', 'none'], path);
  }
  const profile = mac[mac.indexOf('-p') + 1];
  assert.doesNotMatch(profile, /network|system-socket/);
  assert.equal(profile.match(/mach-lookup/g).length, 1);
  assert.ok(linux.includes('--unshare-net'));
});

test('Confinement rules: agy gets its view, its work folder and the named parts of its own folder', () => {
  const backend = { read: ['/home/caller/.gemini/config/config.json'], write: ['/home/caller/.gemini/cli'], keep: [{ path: '/home/caller/.gemini/cli/skills', kind: 'folder' }] };
  const rules = agyRules({ ...TASK, program: '/home/caller/.local/bin/agy', backend });
  const expected = {
    '/home/caller/.local/bin/agy': 'read', [`${TASK.view}/a.txt`]: 'read', [`${TASK.work}/a.txt`]: 'write', '/home/caller/.gemini/cli/log': 'write',
    '/home/caller/.gemini/cli/skills/a': 'read', '/home/caller/.gemini/config/config.json': 'read', '/home/caller/.gemini/config/hooks.json': 'none',
    '/home/caller/.ssh/id': 'none', '/data/agy/work/t2/out/a.txt': 'none', [`${STATE}/tasks/t1`]: 'none',
  };
  const [mac, linux] = ['darwin', 'linux'].map((platform) => lineOf(rules, platform).args);
  for (const [path, access] of Object.entries(expected)) {
    assert.deepEqual([seatbeltAccess(mac, path), bubblewrapAccess(linux, path)], [access, access], path);
  }
  assert.ok(!linux.includes('--unshare-net'));
});

const SAMPLE = Object.freeze({
  read: ['/srv/view'], write: ['/srv/work'], network: true, services: ['com.example.a'],
  keep: [{ path: '/srv/work/a/settings', kind: 'folder' }],
  deny: [{ path: STATE, kind: 'folder' }, { path: '/srv/work/token', kind: 'folder' }],
});
const TOOL = Object.freeze({ command: '/bin/tool', args: ['--flag', 'value'], cwd: '/srv/work', env: { LANG: 'C' } });

test('Confinement: one complete Linux command line', () => {
  const line = lineOf(SAMPLE, 'linux', TOOL);
  const text = line.args.join(' ');
  const programs = ['/usr/bin', '/usr/lib', '/usr/lib32', '/usr/lib64', '/usr/libexec', '/usr/sbin', '/usr/share', '/bin', '/lib', '/lib32', '/lib64', '/sbin'];
  const settings = [
    'alternatives', 'ca-certificates', 'crypto-policies', 'gai.conf', 'group', 'host.conf', 'hosts', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'localtime', 'mime.types',
    'nsswitch.conf', 'os-release', 'passwd', 'pki/ca-trust', 'pki/tls/certs', 'protocols', 'resolv.conf', 'services', 'ssl/certs', 'ssl/openssl.cnf', 'terminfo', 'timezone',
  ];
  const system = [...programs, ...settings.map((name) => `/etc/${name}`)].map((path) => `--ro-bind-try ${path} ${path}`).join(' ');
  const isolation = '--unshare-user --unshare-ipc --unshare-pid --unshare-uts --unshare-cgroup-try --disable-userns --cap-drop ALL --new-session --die-with-parent --add-seccomp-fd 3 --json-status-fd 4';
  const task = [
    '--proc /proc --dev /dev --ro-bind /srv/view /srv/view --bind /srv/work /srv/work --bind /srv/work/a /srv/work/a --ro-bind /srv/work/a/settings /srv/work/a/settings',
    '--perms 0000 --tmpfs /srv/work/token --remount-ro /srv/work/token --remount-ro / --chdir /srv/work -- /bin/tool --flag value',
  ].join(' ');
  assert.equal(text, `${isolation} ${system} ${task}`);
  assert.deepEqual([line.provider, line.limits, line.command, line.cwd, line.env], ['bubblewrap', [], '/usr/bin/bwrap', '/srv/work', { LANG: 'C' }]);
  assert.ok(line.filter.equals(seccompFilter('x64')));
  assert.equal(lineOf({ ...SAMPLE, network: false }, 'linux', TOOL).args.join(' '), `${isolation} --unshare-net ${system} ${task}`);
});

test('Confinement: one complete macOS command line', () => {
  const line = lineOf(SAMPLE, 'darwin', TOOL);
  const at = line.args.indexOf('-p');
  assert.deepEqual(line.args.slice(0, at), [
    '-D', 'READ0=/srv/view', '-D', 'WRITE0=/srv/work', '-D', 'KEEP0=/srv/work/a/settings', '-D', `DENY0=${STATE}`, '-D', 'DENY1=/srv/work/token',
  ]);
  assert.deepEqual(line.args.slice(at + 2), ['--', '/bin/tool', '--flag', 'value']);
  assert.deepEqual([line.provider, line.limits, line.command, line.cwd], ['sandbox-exec', [LIMITS.PROCESS_ENVIRONMENTS], '/usr/bin/sandbox-exec', '/srv/work']);
  const shortened = (profile) => profile.split('\n').map((text) => (text.startsWith('(allow sysctl-read (sysctl-name "') || /^\(allow file-read\* (?:\(literal|process-exec\* file-map-executable \(subpath "\/usr)/.test(text) ? `${text.slice(0, 40)}...` : text));
  const base = [
    '(version 1)', '(deny default)', '(allow process-fork)', '(allow signal process-info* (target same-sandbox))',
    '(allow sysctl-read (sysctl-name "hw.acti...', '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
    '(allow file-read-metadata (literal "/etc") (literal "/tmp") (literal "/var"))', '(allow file-read* process-exec* file-map...', '(allow file-read* (literal "/") (literal...', '(allow file-write-data (literal "/dev/null"))',
  ];
  const network = [
    '(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))', '(allow sysctl-read (sysctl-name-prefix "net.routetable."))',
    '(allow network-outbound (remote tcp "*:443") (remote udp "*:443") (literal "/private/var/run/mDNSResponder"))',
    '(allow network-bind network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))',
  ];
  const parameter = (name) => `(param "${name}")`;
  const task = [
    ...['READ0', 'WRITE0'].map((name) => `(allow file-read-metadata (path-ancestors ${parameter(name)}))`),
    `(allow file-read* process-exec* file-map-executable (subpath ${parameter('READ0')}))`, `(allow file-read* file-write* process-exec* file-map-executable (subpath ${parameter('WRITE0')}))`,
    `(deny file-write* (subpath ${parameter('KEEP0')}))`,
    ...['DENY0', 'DENY1'].map((name) => `(deny file-read* file-write* process-exec* file-map-executable (subpath ${parameter(name)}))`),
    ...['KEEP0', 'DENY0', 'DENY1'].map((name) => `(deny file-write-unlink (path-ancestors ${parameter(name)}))`), `(deny file-write-unlink (literal ${parameter('WRITE0')}))`,
  ];
  assert.deepEqual(shortened(line.args[at + 1]), [...base, ...network, '(allow mach-lookup (global-name "com.example.a"))', ...task]);
  const settings = Array.from(line.args[at + 1].matchAll(/"(\/private\/[^"]+)"/g), ([, path]) => path);
  const names = ['group', 'hosts', 'localtime', 'passwd', 'paths', 'paths.d', 'protocols', 'resolv.conf', 'services', 'shells', 'ssl'];
  const others = ['/private/var/db/dyld', '/private/var/db/timezone', '/private/var/run/resolv.conf', '/private/var/select', '/private/var/run/mDNSResponder'];
  assert.deepEqual(settings, [...names.map((name) => `/private/etc/${name}`), ...others]);
  const closed = lineOf({ ...SAMPLE, network: false, services: [] }, 'darwin', TOOL).args;
  assert.deepEqual(shortened(closed[closed.indexOf('-p') + 1]), [...base, ...task]);
});

test('Confinement: a granted path resolves to its stored form, and a guarded path keeps a link as a link', (t) => {
  const root = makeTempDir(t);
  const folder = join(root, 'Folder');
  mkdirSync(folder);
  writeFileSync(join(folder, 'file'), 'x');
  symlinkSync(folder, join(root, 'link'));
  symlinkSync(join(root, 'nowhere'), join(root, 'dangling'));
  const ignoresCase = existsSync(join(root, 'folder'));
  assert.equal(storedPath(join(root, 'link')), folder);
  assert.equal(storedPath(join(root, 'link', 'file')), join(folder, 'file'));
  assert.deepEqual(guardedPath(join(root, 'link')), { path: join(root, 'link'), kind: 'link' });
  assert.deepEqual(guardedPath(join(root, 'dangling')), { path: join(root, 'dangling'), kind: 'link' });
  assert.deepEqual(guardedPath(join(root, 'link', 'file')), { path: join(folder, 'file'), kind: 'file' });
  assert.deepEqual(guardedPath(join(root, 'link', 'later')), { path: join(folder, 'later'), kind: 'absent' });
  assert.deepEqual(guardedPath(folder), { path: folder, kind: 'folder' });
  if (ignoresCase) assert.deepEqual([storedPath(join(root, 'folder')), guardedPath(join(root, 'folder'))], [folder, { path: folder, kind: 'folder' }]);
  for (const path of ['dangling', 'absent']) assert.throws(() => storedPath(join(root, path)), { code: 'ENOENT' });
  assert.throws(() => guardedPath(join(root, 'absent', 'later')), { code: 'ENOENT' });
});
