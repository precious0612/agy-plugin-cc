// SPDX-License-Identifier: Apache-2.0
/** @file Checks which folders and files an installation may be bound to, and that a refused one is left exactly as it was. */

import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { hostInstance, parseInstance, pathProblem } from '../plugins/agy/scripts/lib/instance.mjs';
import { openInstanceFile } from '../plugins/agy/scripts/lib/instance-file.mjs';
import { isInside, wayTo } from '../plugins/agy/scripts/lib/path-trust.mjs';
import { NO_RIGHTS } from '../plugins/agy/scripts/lib/rights.mjs';
import { openState, probeState } from '../plugins/agy/scripts/lib/state-root.mjs';
import { ALL_RIGHTS, signer } from './authorization-stage.mjs';
import { forAll } from './generators.mjs';
import { USER, asRoot, stageOf } from './instance-stage.mjs';

const mode = (path) => (statSync(path).mode & 0o777).toString(8);
const listing = (folder) => readdirSync(folder, { recursive: true }).map(String).sort();
// Replaces parts of what the system says about chosen paths, for owners and modes that a test cannot create.
const saying = (changes) => (path) => Object.assign(lstatSync(path), changes[path] ?? {});
const refusedWith = (answer, code, base) => {
  assert.equal(answer.ok, false);
  assert.equal(answer.code, code, answer.reason);
  assert.ok(answer.reason.length > 0 && answer.remedy.length > 0);
  assert.ok(!`${answer.reason} ${answer.remedy}`.includes(base), `a path in: ${answer.reason}`);
};

test('only an absolute path in its plain form names a place', () => {
  for (const path of ['/a', '/a b/c', '/Users/x/数据/é', '/a/...b', '/pri$e/x']) assert.equal(pathProblem(path), null, path);
  for (const path of [undefined, null, 7, '', 'a', './a', '~/a', '/', '/a/', '//a', '/a//b', '/a/./b', '/a/../b', '/${X}/a', '/$HOME/a', '$CLAUDE_PLUGIN_DATA', '/a\nb', '/a\0', '/a\u202Eb', '/\uD800']) {
    assert.equal(typeof pathProblem(path), 'string', JSON.stringify(path));
  }
});

test('the place of the plugin copy names its data folder, and a copy elsewhere accepts only the own name', () => {
  const bind = (dataRoot, pluginRoot, seeds) => hostInstance({ dataRoot, pluginRoot, user: 501, limits: ALL_RIGHTS, ...(seeds ? { seeds } : {}) });
  const expected = (pluginRoot, name = 'agy-x', seeds = undefined) => bind(`/p/data/${name}`, pluginRoot, seeds).instance.expectedRoot;
  assert.equal(expected('/p/cache/x/agy/1.0.0'), '/p/data/agy-x');
  assert.equal(expected('/p/cache/my.market_1/agy/1.0.0', 'agy-my-market_1'), '/p/data/agy-my-market_1');
  assert.equal(bind('/p/data/agy-y', '/p/cache/x/agy/1.0.0').code, 'instance_mismatch', 'the same plugin of another marketplace');
  assert.equal(expected('/opt/seed/cache/x/agy/1.0.0'), '/opt/seed/data/agy-x');
  assert.equal(expected('/opt/seed/cache/x/agy/1.0.0', 'agy-x', ['/opt/seed']), null, 'a preinstalled copy keeps its data elsewhere');
  assert.equal(bind('/p/data/agy-y', '/opt/seed/cache/x/agy/1.0.0', ['/opt/seed']).code, 'instance_mismatch');
  assert.equal(expected('/opt/seed-2/cache/x/agy/1.0.0', 'agy-x', ['/opt/seed']), '/opt/seed-2/data/agy-x');
  for (const elsewhere of ['/src/agy', '/p/cache/x/other/1.0.0', '/p/cache/x/agy', '/p/caches/x/agy/1.0.0']) assert.equal(expected(elsewhere), null, elsewhere);
  assert.equal(bind('/p/data/agy-inline', '/src/agy').ok, true);
  for (const foreign of ['/p/data/other-inline', '/p/data/agyx', '/p/data/agy']) assert.equal(bind(foreign, '/src/agy').code, 'instance_mismatch', foreign);
  assert.equal(bind('/p/data/agy-x', 'relative').code, 'instance_unbound');
  assert.equal(hostInstance({ dataRoot: '/p/data/agy-x', pluginRoot: '/src/agy', user: undefined, limits: ALL_RIGHTS }).code, 'instance_unbound');
  const { instance } = bind('/p/data/agy-x', '/src/agy');
  assert.deepEqual([instance.caller, instance.policy, instance.verdictKeys, instance.separate], ['user-501', { trusted: false, standing: NO_RIGHTS, narrower: false, approvalMs: 600_000 }, null, null]);
});

const FILE = Object.freeze({ version: 1, instance: 'build', caller: 'ci', dataRoot: '/srv/agy' });
const parse = (fields, trusted = false) => parseInstance(JSON.stringify({ ...FILE, ...fields }), trusted);

test('an instance file grants nothing that it does not name', () => {
  const { instance } = parse({});
  assert.deepEqual([instance.limits, instance.policy, instance.workspaces, instance.verdictKeys, instance.separate], [NO_RIGHTS, { trusted: false, standing: NO_RIGHTS, narrower: false, approvalMs: 600_000 }, [], null, null]);
  const full = parse({ workspaces: ['/srv/a'], limits: { read: ['./'], commands: true }, standing: { commands: true }, narrower: true, verdictKeys: [signer().publicKey], separateIdentity: { hostUser: 501, since: '2026-12-27T00:00:00Z' } }, true).instance;
  assert.deepEqual([full.limits, full.policy], [{ ...NO_RIGHTS, read: ['./'], commands: true }, { trusted: true, standing: { ...NO_RIGHTS, commands: true }, narrower: true, approvalMs: 600_000 }]);
  assert.deepEqual([full.workspaces, full.separate.hostUser], [['/srv/a'], 501]);
  // Tool folders open files to every command, so only the administrator can name them.
  const tools = { toolchain: ['/opt/node'], searchPath: ['/opt/node/bin'] };
  assert.deepEqual([parse(tools, true), parse(tools), parse({}, true)].map((one) => one.instance.commandTools), [tools, { toolchain: [], searchPath: [] }, { toolchain: [], searchPath: [] }]);
});

test('an instance file of another form is refused without repeating its content', () => {
  const secret = 'SECRET';
  const wrong = [
    { version: 2 }, { version: '1' }, { instance: '../x' }, { caller: '' }, { dataRoot: 'srv' }, { dataRoot: undefined }, { [secret]: 1 }, { workspaces: [secret] }, { workspaces: '/srv' }, { workspaces: ['/srv/${X}'] }, { toolchain: [secret] }, { toolchain: '/srv' }, { searchPath: ['bin'] },
    { limits: { [secret]: true } }, { limits: { read: ['/etc'] } }, { limits: 'all' }, { standing: { write: true } }, { narrower: 'yes' }, { verdictKeys: [] }, { verdictKeys: [secret] }, { verdictKeys: null },
    { verdictKeys: [signer().publicKey, secret] }, { separateIdentity: { hostUser: 501, since: '2026-12-27T00:00:00Z', [secret]: 1 } },
    { separateIdentity: { hostUser: 0, since: '2026-12-27T00:00:00Z' } }, { separateIdentity: { hostUser: 501 } }, { separateIdentity: { hostUser: 501, since: 'yesterday' } }, { separateIdentity: null },
  ];
  for (const fields of wrong) {
    const answer = parse(fields);
    assert.equal(answer.code, 'instance_unbound', JSON.stringify(fields));
    assert.doesNotMatch(answer.reason, /SECRET|srv|etc/, answer.reason);
  }
  for (const text of ['', '{', 'null', '[]', '"x"', '{"version":1}']) assert.equal(parseInstance(text, true).code, 'instance_unbound', text);
});

test('damage to an instance file never makes it grant more', () => {
  const fields = { ...FILE, workspaces: ['/srv/a'], limits: { read: ['src/'] }, standing: {}, narrower: false };
  forAll(1500, 321, (random) => {
    const names = Object.keys(fields);
    const name = names[Math.floor(random() * names.length)];
    const values = [undefined, null, true, 1, 'true', [], {}, [true], { write: 'yes' }];
    const answer = parseInstance(JSON.stringify({ ...fields, [name]: values[Math.floor(random() * values.length)] }), random() < 0.5);
    if (!answer.ok) return;
    const { limits, policy } = answer.instance;
    assert.deepEqual([limits.write, limits.commands, policy.standing], [[], false, NO_RIGHTS], name);
    assert.ok(limits.read.length === 0 || limits.read[0] === 'src/');
  });
});

test('an instance file is read only as a plain, small file that nobody else can change', (t) => {
  const { base } = stageOf(t);
  const dataRoot = join(base, 'data');
  mkdirSync(dataRoot, { mode: 0o700 });
  const content = JSON.stringify({ ...FILE, dataRoot });
  const place = (name, folderMode = 0o700) => {
    const folder = join(base, name);
    mkdirSync(folder);
    chmodSync(folder, folderMode);
    writeFileSync(join(folder, 'instance.json'), content, { mode: 0o600 });
    return join(folder, 'instance.json');
  };
  const open = (path, statsOf) => openInstanceFile(path, { user: USER, ...(statsOf ? { statsOf } : {}) });
  const good = place('good');
  assert.equal(open(good).ok, true, open(good).reason);
  assert.equal(open(place('sticky', 0o1777)).ok, true);
  chmodSync(good, 0o644);
  assert.equal(open(good).ok, true, 'others may read it');
  symlinkSync(good, join(base, 'link.json'));
  symlinkSync(dirname(good), join(base, 'folder-link'));
  assert.equal(open(join(base, 'folder-link', 'instance.json')).ok, true, 'a link above it leads to the real place');
  const large = place('large');
  writeFileSync(large, `${content}${' '.repeat(64 * 1024)}`);
  const writable = place('writable');
  chmodSync(writable, 0o622);
  const bad = [join(base, 'link.json'), dirname(good), join(base, 'none.json'), 'instance.json', undefined, large, writable, place('open', 0o777)];
  for (const path of bad) refusedWith(open(path), 'instance_unbound', base);
  refusedWith(open(good, saying({ [good]: { uid: USER + 1 } })), 'instance_unbound', base);
  refusedWith(open(good, saying({ [dirname(good)]: { uid: USER + 1 } })), 'instance_unbound', base);
  refusedWith(open(good, saying({ [good]: { ino: 1 } })), 'instance_unbound', base);
  refusedWith(open(good, saying({ [good]: { mode: 0o100660, gid: USER + 7 } })), 'instance_unbound', base);
  assert.equal(open(good, saying({ [good]: { mode: 0o100660, gid: USER } })).ok, true, 'the private group of the user');
  assert.equal(openInstanceFile(good, { user: undefined }).ok, process.getuid !== undefined);
});

test('an instance file in a workspace is found out also when the workspace is named through a link', (t) => {
  const { base } = stageOf(t);
  for (const folder of ['data', 'repo']) mkdirSync(join(base, folder), { mode: 0o700 });
  symlinkSync(join(base, 'repo'), join(base, 'repo-link'));
  const path = join(base, 'repo', 'instance.json');
  const write = (workspaces) => writeFileSync(path, JSON.stringify({ ...FILE, dataRoot: join(base, 'data'), workspaces }), { mode: 0o600 });
  write([join(base, 'repo-link')]);
  refusedWith(openInstanceFile(path, { user: USER }), 'instance_unbound', base);
  write([join(base, 'not-there')]);
  assert.equal(openInstanceFile(path, { user: USER }).ok, true);
});

test('only a file that the administrator alone can change is trusted', (t) => {
  const { base } = stageOf(t);
  mkdirSync(join(base, 'data'), { mode: 0o700 });
  const path = join(base, 'instance.json');
  writeFileSync(path, JSON.stringify({ ...FILE, dataRoot: join(base, 'data') }), { mode: 0o600 });
  const trusted = (statsOf) => openInstanceFile(path, { user: USER, statsOf }).instance.policy.trusted;
  assert.equal(trusted(asRoot), true);
  assert.equal(trusted(lstatSync), false);
  for (const own of [path, base, dirname(base)]) assert.equal(trusted((one) => (one === own ? Object.assign(asRoot(one), { uid: USER }) : asRoot(one))), false, own);
  assert.equal(trusted((one) => (one === dirname(base) ? Object.assign(asRoot(one), { mode: 0o41777 }) : asRoot(one))), false, 'a folder in which others can create names');
});

test('a data folder that is missing, a link, a file, shared or foreign is refused and stays untouched', (t) => {
  const { host, open, base } = stageOf(t);
  const own = host('home');
  const { dataRoot } = own;
  const local = { ...own, pluginRoot: join(base, 'src', 'agy') };
  const at = (name) => ({ ...local, dataRoot: join(base, name) });
  writeFileSync(join(base, 'agy-file'), '');
  symlinkSync(dataRoot, join(base, 'agy-link'));
  mkdirSync(join(base, 'agy-shared'));
  chmodSync(join(base, 'agy-shared'), 0o777);
  mkdirSync(join(base, 'open'));
  chmodSync(join(base, 'open'), 0o777);
  mkdirSync(join(base, 'open', 'agy-below'), { mode: 0o700 });
  const before = listing(base);
  for (const name of ['agy-missing', 'agy-file', 'agy-link', 'agy-shared', 'open/agy-below']) refusedWith(open(at(name)), 'instance_unbound', base);
  refusedWith(open(own, { statsOf: saying({ [dataRoot]: { uid: USER + 1 } }) }), 'instance_unbound', base);
  refusedWith(open(own, { statsOf: saying({ [dirname(dataRoot)]: { uid: USER + 1 } }) }), 'instance_unbound', base);
  refusedWith(open(own, { workspaces: [join(base, 'no-such-workspace')] }), 'instance_unbound', base);
  refusedWith(open(own, { create: false }), 'state_unavailable', base);
  assert.deepEqual(listing(base), before);
  assert.equal(mode(join(base, 'agy-shared')), '777');
});

test('a readable data folder of the host is fine, and the state folder inside is private', (t) => {
  const { host, open } = stageOf(t);
  const own = host('home');
  chmodSync(own.dataRoot, 0o755);
  writeFileSync(join(own.dataRoot, 'note.txt'), 'x');
  const { state } = open(own, { workspaces: [dirname(own.pluginRoot)] });
  assert.deepEqual([mode(own.dataRoot), mode(state.folder), mode(join(state.folder, 'instance.json'))], ['755', '700', '600']);
  assert.deepEqual(listing(own.dataRoot), ['note.txt', 'state', 'state/instance.json']);
  assert.deepEqual(open(own, { create: false }).state, state);
  assert.equal(state.protectedSince, null);
});

test('a state folder that others can enter, or that is no folder, is refused and keeps its mode', (t) => {
  const { host, open, base } = stageOf(t);
  const [entered, linked, filed] = ['a', 'b', 'c'].map((home) => host(home));
  mkdirSync(join(entered.dataRoot, 'state'));
  chmodSync(join(entered.dataRoot, 'state'), 0o750);
  mkdirSync(join(base, 'elsewhere'), { mode: 0o700 });
  symlinkSync(join(base, 'elsewhere'), join(linked.dataRoot, 'state'));
  writeFileSync(join(filed.dataRoot, 'state'), '');
  for (const entry of [entered, linked, filed]) refusedWith(open(entry), 'instance_unbound', base);
  assert.equal(mode(join(entered.dataRoot, 'state')), '750');
  assert.deepEqual([listing(join(entered.dataRoot, 'state')), listing(join(base, 'elsewhere'))], [[], []]);
});

test('a copied, a moved and a foreign state folder do not match, and nothing in them changes', (t) => {
  const { host, open, base } = stageOf(t);
  const [first, copied, moved] = ['first', 'copied', 'moved'].map((home) => host(home));
  open(first);
  cpSync(join(first.dataRoot, 'state'), join(copied.dataRoot, 'state'), { recursive: true });
  chmodSync(join(copied.dataRoot, 'state'), 0o700);
  const before = readFileSync(join(copied.dataRoot, 'state', 'instance.json'), 'utf8');
  refusedWith(open(copied), 'instance_mismatch', base);
  assert.equal(readFileSync(join(copied.dataRoot, 'state', 'instance.json'), 'utf8'), before);
  renameSync(join(first.dataRoot, 'state'), join(moved.dataRoot, 'state'));
  refusedWith(open(moved), 'instance_mismatch', base);
  assert.equal(open(first).ok, true, 'the first installation starts empty again');
});

test('a marker of another form, size or kind is refused, and one that was taken away from tasks too', (t) => {
  const { host, open, base } = stageOf(t);
  const own = host('home');
  const { state } = open(own);
  const marker = join(state.folder, 'instance.json');
  const good = JSON.parse(readFileSync(marker, 'utf8'));
  for (const content of ['', '{}', 'null', JSON.stringify({ ...good, kind: 'file' }), JSON.stringify({ ...good, id: 'agy-other' }), JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, extra: 1 }), `${JSON.stringify(good)}${' '.repeat(9000)}`]) {
    writeFileSync(marker, content);
    refusedWith(open(own), 'instance_mismatch', base);
    assert.equal(readFileSync(marker, 'utf8'), content);
  }
  renameSync(marker, join(base, 'marker.json'));
  symlinkSync(join(base, 'marker.json'), marker);
  refusedWith(open(own), 'instance_mismatch', base);
  renameSync(marker, join(base, 'marker-link'));
  mkdirSync(join(state.folder, 'tasks'));
  refusedWith(open(own), 'instance_mismatch', base);
  assert.equal(existsSync(marker), false);
});

test('looking alone never writes a marker, and a folder that appears meanwhile is used after the same checks', (t) => {
  const { host, open, base } = stageOf(t);
  const [bare, meanwhile] = [host('bare'), host('meanwhile')];
  mkdirSync(join(bare.dataRoot, 'state'), { mode: 0o700 });
  refusedWith(open(bare, { create: false }), 'state_unavailable', base);
  assert.deepEqual(listing(join(bare.dataRoot, 'state')), []);
  assert.equal(open(bare).ok, true, 'an interrupted first start is completed');
  const folder = join(meanwhile.dataRoot, 'state');
  const appearing = () => {
    let first = true;
    return (path) => {
      if (path !== folder || !first) return lstatSync(path);
      first = false;
      mkdirSync(folder, { mode: 0o700 });
      throw Object.assign(new Error('not there yet'), { code: 'ENOENT' });
    };
  };
  assert.equal(open(meanwhile, { statsOf: appearing() }).ok, true);
});

test('the marker of the older plugin is neither read nor removed', (t) => {
  const { host, open } = stageOf(t);
  const own = host('home');
  const folder = join(own.dataRoot, 'state');
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'root.json'), 'not even JSON', { mode: 0o600 });
  assert.equal(open(own).ok, true);
  assert.equal(readFileSync(join(folder, 'root.json'), 'utf8'), 'not even JSON');
});

test('a data folder that the component cannot write gives a refusal and no other folder', { skip: USER === 0 && 'the administrator can write everywhere' }, (t) => {
  const { host, open, base } = stageOf(t);
  const own = host('home');
  const before = listing(base);
  chmodSync(own.dataRoot, 0o500);
  const answer = open(own);
  // WHY: the removal of the test folder needs the mode back, also when a check below fails.
  chmodSync(own.dataRoot, 0o700);
  refusedWith(answer, 'state_unavailable', base);
  assert.match(answer.reason, /\(EACCES\)/);
  assert.deepEqual(listing(base), before);
});

test('a probe that cannot write or cannot clean up is a refusal, and it never touches an existing object', async (t) => {
  const { host, open, base } = stageOf(t);
  const { state } = open(host('home'));
  const names = [];
  const taken = await probeState(state, (name) => {
    names.push(name);
    writeFileSync(join(state.folder, name), 'of someone else');
  });
  refusedWith(taken, 'state_unavailable', base);
  assert.match(taken.reason, /\(EEXIST\)/);
  assert.equal(readFileSync(join(state.folder, names[0]), 'utf8'), 'of someone else');
  refusedWith(await probeState({ ...state, folder: join(base, 'none') }, () => {}), 'state_unavailable', base);
});

test('records count as protected only where the host can neither write nor become the component', (t) => {
  const { base } = stageOf(t);
  const dataRoot = join(base, 'data');
  mkdirSync(dataRoot, { mode: 0o700 });
  const HOST = USER + 1;
  const since = '2026-12-27T00:00:00Z';
  const opened = (fields = {}, trusted = true, changes = {}) => {
    const { instance } = parse({ dataRoot, separateIdentity: { hostUser: HOST, since }, ...fields }, trusted);
    const above = Object.fromEntries([base, dirname(base)].map((path) => [path, { mode: 0o40755 }]));
    const everywhere = (path) => {
      const stats = saying({ ...above, ...changes })(path);
      return path.startsWith(dirname(base)) ? stats : Object.assign(stats, { uid: 0, mode: 0o40755 });
    };
    return openState(instance, { workspaces: [], create: true, user: USER, statsOf: everywhere });
  };
  assert.equal(opened().state.protectedSince, Date.parse(since));
  assert.equal(opened({}, false).state.protectedSince, null, 'the file could be written by the host');
  assert.equal(opened({ separateIdentity: undefined }).state.protectedSince, null);
  assert.equal(opened({ separateIdentity: { hostUser: USER, since } }).state.protectedSince, null, 'the host is the component');
  assert.equal(opened({}, true, { [base]: { mode: 0o41777 } }).state.protectedSince, null, 'the host can create names above');
  assert.equal(opened({}, true, { [base]: { uid: HOST } }).code, 'instance_unbound');
  for (const place of [base, dataRoot]) assert.equal(opened({}, true, { [place]: { mode: 0o40770, gid: USER } }).state.protectedSince, null, 'the host may belong to the group');
});

test('a folder is recognised under its second name', { skip: !existsSync('/System/Volumes/Data') && 'only macOS gives a second name' }, (t) => {
  const { host, open, openFile, base } = stageOf(t);
  const own = host('home');
  const second = (path) => `/System/Volumes/Data${path}`;
  assert.equal(existsSync(second(base)), true);
  for (const workspace of [base, own.dataRoot]) refusedWith(open(own, { workspaces: [second(workspace)] }), 'instance_unbound', base);
  assert.deepEqual(listing(own.dataRoot), []);
  mkdirSync(join(base, 'repo'));
  mkdirSync(join(base, 'data'), { mode: 0o700 });
  refusedWith(openFile({ ...FILE, dataRoot: join(base, 'data'), workspaces: [second(join(base, 'repo'))] }, { folder: join(base, 'repo') }), 'instance_unbound', base);
});

test('a link on the way is examined like a folder', (t) => {
  const { host, open, base } = stageOf(t);
  const own = { ...host('home'), pluginRoot: join(base, 'src', 'agy') };
  const { dataRoot } = own;
  mkdirSync(join(base, 'private'));
  mkdirSync(join(base, 'shared'));
  chmodSync(join(base, 'shared'), 0o777);
  const through = (folder) => {
    symlinkSync(dirname(dataRoot), join(base, folder, 'link'));
    return { ...own, dataRoot: join(base, folder, 'link', 'agy-agy-plugins') };
  };
  const [good, bad] = [through('private'), through('shared')];
  refusedWith(open(bad), 'instance_unbound', base);
  assert.deepEqual(listing(dataRoot), []);
  refusedWith(open(good, { statsOf: saying({ [join(base, 'private', 'link')]: { uid: USER + 1 } }) }), 'instance_unbound', base);
  assert.equal(open(good).state.folder, join(dataRoot, 'state'), 'the state knows only the real place');
  const file = join(dataRoot, '..', 'instance.json');
  mkdirSync(join(base, 'data'), { mode: 0o700 });
  writeFileSync(file, JSON.stringify({ ...FILE, dataRoot: join(base, 'data') }), { mode: 0o600 });
  assert.equal(openInstanceFile(join(base, 'private', 'link', 'instance.json'), { user: USER }).ok, true);
  refusedWith(openInstanceFile(join(base, 'shared', 'link', 'instance.json'), { user: USER }), 'instance_unbound', base);
});

test('a link that changes while it is examined leads nowhere', (t) => {
  const { host, open, base } = stageOf(t);
  const own = { ...host('home'), pluginRoot: join(base, 'src', 'agy') };
  const other = join(base, 'repo', 'agy-agy-plugins');
  mkdirSync(other, { recursive: true });
  const link = join(base, 'link');
  symlinkSync(dirname(own.dataRoot), link);
  const swapping = (path) => {
    const stats = lstatSync(path);
    if (path === own.dataRoot && lstatSync(link, { throwIfNoEntry: false })) {
      unlinkSync(link);
      symlinkSync(dirname(other), link);
    }
    return stats;
  };
  open({ ...own, dataRoot: join(link, 'agy-agy-plugins') }, { statsOf: swapping, workspaces: [join(base, 'repo')] });
  assert.deepEqual(listing(other), []);
});

test('a data folder that is replaced between two looks is refused', (t) => {
  const { host, open, base } = stageOf(t);
  const own = host('home');
  for (const change of [{ ino: 1 }, { dev: 1 }]) {
    let looks = 0;
    const replaced = (path) => {
      if (path === own.dataRoot) looks += 1;
      return Object.assign(lstatSync(path), path === own.dataRoot && looks === 3 ? change : {});
    };
    const answer = open(own, { statsOf: replaced });
    refusedWith(answer, 'instance_unbound', base);
    assert.match(answer.reason, /was replaced/);
  }
  assert.deepEqual(listing(own.dataRoot), []);
});

test('the way to a place follows links of every form and stops in a circle', (t) => {
  const { base } = stageOf(t);
  mkdirSync(join(base, 'a', 'b'), { recursive: true });
  writeFileSync(join(base, 'a', 'end'), '');
  symlinkSync('../a/./b/..', join(base, 'a', 'back'));
  symlinkSync(join(base, 'a', 'back', 'end'), join(base, 'absolute'));
  symlinkSync('round', join(base, 'round'));
  const { ino } = lstatSync(join(base, 'a', 'end'));
  for (const path of ['a/end', 'a/back/end', 'absolute', 'a//b/../end']) assert.equal(wayTo(join(base, path), lstatSync).at(-1).ino, ino, path);
  const links = wayTo(join(base, 'absolute'), lstatSync).filter((stats) => stats.isSymbolicLink()).length;
  assert.equal(links, 2);
  assert.throws(() => wayTo(join(base, 'round'), lstatSync), { code: 'ELOOP' });
  assert.throws(() => wayTo(join(base, 'none'), lstatSync), { code: 'ENOENT' });
  assert.deepEqual([isInside(join(base, 'a', 'b'), base), isInside(base, base), isInside(base, join(base, 'a')), isInside(base, '/')], [true, true, false, true]);
});

test('an instance file that cannot be read, vanished or names an impossible time is refused without its path', (t) => {
  const { base, openFile } = stageOf(t);
  mkdirSync(join(base, 'data'), { mode: 0o700 });
  const path = join(base, 'instance.json');
  writeFileSync(path, JSON.stringify({ ...FILE, dataRoot: join(base, 'data') }), { mode: 0o000 });
  // WHY: the administrator can read every file, whatever its mode says.
  if (USER !== 0) {
    refusedWith(openInstanceFile(path, { user: USER }), 'instance_unbound', base);
    assert.match(openInstanceFile(path, { user: USER }).reason, /cannot be read \(EACCES\)/);
  }
  refusedWith(openInstanceFile(join(base, 'gone'), { user: USER, statsOf: (one) => (one.endsWith('gone') ? lstatSync(path) : lstatSync(one)) }), 'instance_unbound', base);
  chmodSync(path, 0o600);
  const at = (since) => openFile({ ...FILE, dataRoot: join(base, 'data'), separateIdentity: { hostUser: USER + 1, since } }).ok;
  assert.equal(at('2028-02-29T23:59:59Z'), true);
  for (const since of ['2026-99-99T99:99:99Z', '2026-02-31T00:00:00Z', '2027-02-29T00:00:00Z', '2026-12-27T24:00:00Z']) assert.equal(at(since), false, since);
});

test('a component that runs as the administrator trusts no file, because it could have written it', (t) => {
  const { base } = stageOf(t);
  mkdirSync(join(base, 'data'), { mode: 0o700 });
  const path = join(base, 'instance.json');
  writeFileSync(path, JSON.stringify({ ...FILE, dataRoot: join(base, 'data') }), { mode: 0o600 });
  assert.equal(openInstanceFile(path, { user: 0, statsOf: asRoot }).instance.policy.trusted, false);
});

test('a workspace must be a real, absolute folder outside of the data, also one of the installation itself', (t) => {
  const { host, open, openFile, base } = stageOf(t);
  const own = host('home');
  for (const workspace of ['.', 'docs', '', '${PWD}', `${base}/x/../y`]) refusedWith(open(own, { workspaces: [workspace] }), 'instance_unbound', base);
  const dataRoot = join(base, 'data', 'agy');
  mkdirSync(join(dataRoot, 'inside'), { recursive: true, mode: 0o700 });
  mkdirSync(join(base, 'place'));
  for (const workspace of [join(base, 'data'), dataRoot, join(dataRoot, 'inside')]) refusedWith(openFile({ ...FILE, dataRoot, workspaces: [workspace] }, { folder: join(base, 'place') }), 'instance_unbound', base);
  assert.deepEqual(listing(dataRoot), ['inside']);
});

test('one data folder serves one installation, whoever asks second', (t) => {
  const { openFile, open, base } = stageOf(t);
  const dataRoot = join(base, 'agy-shared');
  mkdirSync(dataRoot, { mode: 0o700 });
  assert.equal(openFile({ ...FILE, instance: 'agy-shared', dataRoot }).ok, true);
  refusedWith(openFile({ ...FILE, instance: 'other', dataRoot }), 'instance_mismatch', base);
  refusedWith(open({ dataRoot, pluginRoot: join(base, 'src', 'agy'), user: USER, limits: ALL_RIGHTS }), 'instance_mismatch', base);
  assert.equal(openFile({ ...FILE, instance: 'agy-shared', caller: 'someone-else', dataRoot }).ok, true, 'callers share an installation and differ in their tasks');
});

test('a state folder of another user is refused, and an unusual umask locks nobody out', (t) => {
  const { host, open, base } = stageOf(t);
  const [foreign, narrow] = [host('foreign'), host('narrow')];
  const folder = open(foreign).state.folder;
  refusedWith(open(foreign, { statsOf: saying({ [folder]: { uid: USER + 1 } }) }), 'instance_unbound', base);
  const before = process.umask(0o477);
  try {
    assert.equal(open(narrow).ok, true);
  } finally {
    process.umask(before);
  }
  assert.deepEqual([mode(join(narrow.dataRoot, 'state')), mode(join(narrow.dataRoot, 'state', 'instance.json')), open(narrow).ok], ['700', '600', true]);
});

test('each refusal says what helps for exactly its reason', (t) => {
  const { host, open, base } = stageOf(t);
  const [shared, above, moved] = ['shared', 'above', 'moved'].map((home) => host(home));
  chmodSync(shared.dataRoot, 0o777);
  assert.match(open(shared).remedy, /chmod go-w/);
  assert.match(open(above, { workspaces: [base] }).remedy, /project folder and not in the home folder/);
  chmodSync(join(base, 'above'), 0o777);
  assert.match(open(above).remedy, /every folder above/);
  open(moved);
  chmodSync(join(moved.dataRoot, 'state'), 0o755);
  assert.match(open(moved).remedy, /chmod 700/);
  chmodSync(join(moved.dataRoot, 'state'), 0o700);
  writeFileSync(join(moved.dataRoot, 'state', 'instance.json'), '{}');
  assert.match(open(moved).remedy, /aside to start empty/);
});

test('a system that does not tell users apart is refused', () => {
  const { instance } = parse({});
  const original = process.getuid;
  process.getuid = undefined;
  try {
    assert.equal(openState(instance, { workspaces: [], create: true }).code, 'instance_unbound');
    assert.equal(openInstanceFile('/x.json').code, 'instance_unbound');
  } finally {
    process.getuid = original;
  }
});
