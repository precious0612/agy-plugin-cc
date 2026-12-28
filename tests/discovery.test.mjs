// SPDX-License-Identifier: Apache-2.0
/** @file Checks what an installation tells about itself, what it tells before a submission, and from where it knows for whom it works. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ABILITIES, BACKEND_RIGHTS, GUARANTEES, abilitiesFor, optionsFor } from '../plugins/agy/scripts/lib/abilities.mjs';
import { confinementHere } from '../plugins/agy/scripts/lib/confine.mjs';
import { describe } from '../plugins/agy/scripts/lib/discovery.mjs';
import { TOOLS, openOperations } from '../plugins/agy/scripts/lib/operations.mjs';
import { rememberLimits } from '../plugins/agy/scripts/lib/remembered-limits.mjs';
import { NO_RIGHTS, RIGHT_NAMES, rightsProblem } from '../plugins/agy/scripts/lib/rights.mjs';
import { situationAt } from '../plugins/agy/scripts/lib/server-start.mjs';
import { openState } from '../plugins/agy/scripts/lib/state-root.mjs';
import { openTasks } from '../plugins/agy/scripts/lib/task-operations.mjs';
import { CHANNELS, rawRequest, signer } from './authorization-stage.mjs';
import { PLUGIN_ROOT, installFakeAgy } from './helpers.mjs';
import { USER, stageOf } from './instance-stage.mjs';
import { signInAt } from './run-stage.mjs';
import { everythingIn } from './view-stage.mjs';

const MAC = Object.freeze({ platform: 'darwin', arch: 'arm64' });
const CONFINED = Object.freeze(confinementHere({ ...MAC, exists: () => true }));

// A host with its data folder, a copy of the plugin and a project, and the start of the component there.
const hostOf = (t) => {
  const { base, host } = stageOf(t);
  const { dataRoot, pluginRoot } = host('home');
  const project = join(base, 'project');
  mkdirSync(project);
  mkdirSync(join(pluginRoot, '.claude-plugin'));
  writeFileSync(join(pluginRoot, '.claude-plugin/plugin.json'), '{"version":"9.8.7"}');
  const env = { CLAUDE_PLUGIN_DATA: dataRoot, CLAUDE_PROJECT_DIR: project };
  // WHY: the machine of the test need not have the tool that confines a program, so the tests that depend on it name the answer.
  const start = ({ confinement = CONFINED, ...fields } = {}) => ({ ...situationAt({ args: ['--host', 'claude'], env, pluginRoot, user: USER, system: MAC, execArgv: ['--disable-sigusr1'], ...fields }), confinement });
  const bin = join(base, 'bin');
  mkdirSync(bin);
  installFakeAgy(bin);
  signInAt(dataRoot);
  // What a start would find: an agy, and no settings of a user.
  const port = { env: { PATH: bin, HOME: join(base, 'user') }, channels: CHANNELS };
  return { base, dataRoot, pluginRoot, project, env, start, port };
};

const fileOf = (base, fields = {}) => {
  const [dataRoot, project, path] = ['data', 'project', 'instance.json'].map((name) => join(base, name));
  for (const folder of [dataRoot, project]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ version: 1, instance: 'build', caller: 'ci', dataRoot, workspaces: [project], limits: { read: ['./'], commands: true }, ...fields }), { mode: 0o600 });
  return path;
};

test('the installation comes from the start alone, and nothing else is tried', (t) => {
  const { base, start, env, dataRoot, project } = hostOf(t);
  const known = start();
  assert.deepEqual([known.version, known.binding.ok, known.binding.instance.dataRoot, known.workspaces, known.host, known.channels], ['9.8.7', true, dataRoot, [project], { client: 'claude-code', surface: 'unknown' }, []]);
  // What needs an approval is allowed through this host, because its user gives the approval there. No web address is known yet.
  assert.deepEqual(known.binding.instance.limits, { read: ['./'], write: ['./'], domains: [], commands: true, webSearch: true, connectors: true, subagents: true, extensions: true });
  const path = fileOf(base);
  const byFile = start({ args: ['--instance', path] });
  assert.deepEqual([byFile.binding.instance.id, byFile.workspaces, byFile.host, byFile.channels], ['build', [project], { client: null, surface: 'unknown' }, []]);
  for (const args of [[], ['--host'], ['--host', 'other'], ['--instance'], ['--host', 'claude', '--instance', path], ['--instance', path, 'x'], ['claude', '--host'], ['--instance', 'instance.json'], ['--instance', join(base, 'missing.json')]]) {
    const { binding, workspaces } = start({ args });
    assert.deepEqual([binding.ok, binding.code, workspaces], [false, 'instance_unbound', []], args.join(' '));
  }
  for (const CLAUDE_PLUGIN_DATA of [undefined, '', '${CLAUDE_PLUGIN_DATA}', 'relative', '/']) assert.equal(start({ env: { ...env, CLAUDE_PLUGIN_DATA } }).binding.code, 'instance_unbound', String(CLAUDE_PLUGIN_DATA));
  for (const CLAUDE_PROJECT_DIR of [undefined, '', 'relative', '${CLAUDE_PROJECT_DIR}']) assert.deepEqual(start({ env: { ...env, CLAUDE_PROJECT_DIR } }).workspaces, []);
  assert.equal(start({ pluginRoot: join(base, 'nothing-there') }).version, 'unknown');
});

test('only a surface where a notice was seen, or an owner who answers for the display, gives a way to show one', (t) => {
  const { base, start, env } = hostOf(t);
  const on = (CLAUDE_CODE_ENTRYPOINT) => { const { host, channels } = start({ env: { ...env, CLAUDE_CODE_ENTRYPOINT } }); return [host.surface, channels]; };
  assert.deepEqual(['cli', 'claude-vscode', 'sdk-cli', 'CLI', '', undefined].map(on), [['terminal', ['repeated_progress', 'native_question']], ['vscode', []], ['unknown', []], ['unknown', []], ['unknown', []], ['unknown', []]]);
  const declared = start({ args: ['--instance', fileOf(base, { showsNotices: true })], env: { CLAUDE_CODE_ENTRYPOINT: 'cli' } });
  assert.deepEqual([declared.host, declared.channels], [{ client: null, surface: 'declared' }, ['declared_progress']]);
});

test('a server into which another program could load code is known as such, and the language of the system is taken over', (t) => {
  const { start, env } = hostOf(t);
  assert.deepEqual([start().isGuarded, start({ execArgv: [] }).isGuarded, start({ env: { ...env, NODE_OPTIONS: '--inspect' } }).isGuarded, start({ env: { ...env, NODE_OPTIONS: '' } }).isGuarded], [true, false, false, true]);
  const spoken = [[{ LANG: 'zh_CN.UTF-8' }, 'zh'], [{ LANG: 'zh_CN.UTF-8', LC_ALL: 'en_US.UTF-8' }, 'en'], [{ LC_MESSAGES: 'zh_TW' }, 'zh'], [{ LC_ALL: '', LANG: 'zh_CN' }, 'zh'], [{ LANG: 'de_DE.UTF-8' }, 'en'], [{}, 'en']];
  for (const [names, language] of spoken) assert.equal(start({ env: { ...env, ...names } }).language, language, JSON.stringify(names));
});

test('a preinstalled copy keeps its data in the folder that the host names', (t) => {
  const { base, start, env } = hostOf(t);
  const seed = join(base, 'seed');
  const pluginRoot = join(seed, 'cache', 'agy-plugins', 'agy', '1.0.0');
  const seeds = (text) => start({ pluginRoot, env: { ...env, CLAUDE_CODE_PLUGIN_SEED_DIR: text } }).binding.instance.expectedRoot;
  assert.deepEqual([seeds(`/other:${seed}`), seeds('/other')], [null, join(seed, 'data', 'agy-agy-plugins')]);
});

test('each ability tells four facts apart, and what holds on one kind of system is not claimed for another', (t) => {
  const { instance } = hostOf(t).start().binding;
  const finding = (platform, text) => ({ platform, on: `with ${platform}`, text });
  const ability = { name: 'read', built: true, tools: [], conditions: ['c'], limits: [finding(null, 'always'), finding('darwin', 'only mac'), finding('linux', 'only linux')], proof: [finding('darwin', 'seen')], untested: ['u'] };
  const on = (platform, fields = {}) => abilitiesFor({ instance, system: { platform, arch: 'arm64' }, isConfinable: true, abilities: [ability], ...fields })[0];
  assert.deepEqual(on('darwin'), { name: 'read', declared: true, available: true, authorized: 'yes', verified: true, conditions: ['c'], limits: ['always', 'only mac'], proof: [{ on: 'with darwin', shown: 'seen', countsHere: true }], untested: ['u'] });
  assert.deepEqual(on('linux'), { ...on('darwin'), verified: false, limits: ['always', 'only linux'], proof: [{ on: 'with darwin', shown: 'seen', countsHere: false }], untested: ['Nobody has shown it on this kind of system with a real agy.', 'u'] });
  assert.deepEqual([on('darwin', { isConfinable: false }).available, on('darwin', { abilities: [{ ...ability, built: false }] }).available], [false, false]);
  // A proof on one processor says nothing about another one.
  const verifiedOn = (arch) => abilitiesFor({ instance, system: { platform: 'darwin', arch }, isConfinable: true }).filter(({ verified }) => verified).map(({ name }) => name);
  assert.deepEqual([verifiedOn('arm64'), verifiedOn('x64')], [['text', 'read'], []]);
  const authorized = (limits, policy = instance.policy) => Object.fromEntries(abilitiesFor({ instance: { ...instance, limits: { ...NO_RIGHTS, ...limits }, policy }, system: MAC, isConfinable: true }).map((one) => [one.name, one.authorized]));
  assert.deepEqual(authorized({ read: ['src/'], write: ['src/'], domains: ['a.example'], commands: true }), { text: 'yes', read: 'yes', write: 'after_approval', domains: 'yes', commands: 'after_approval', webSearch: 'no', connectors: 'no', subagents: 'no', extensions: 'no', resume: 'yes' });
  assert.equal(authorized({ commands: true }, { trusted: true, standing: { ...NO_RIGHTS, commands: true } }).commands, 'yes');
  assert.ok(abilitiesFor({ instance: null, system: MAC, isConfinable: true }).every((one) => one.authorized === 'unknown'));
});

test('the list of abilities covers every right once, says something about each, and names what can be used', () => {
  assert.deepEqual(ABILITIES.map(({ name }) => name), ['text', ...RIGHT_NAMES, 'resume']);
  for (const { name, conditions, limits } of ABILITIES) assert.ok(conditions.length >= 2 && limits.length > 0, name);
  assert.deepEqual(ABILITIES.filter(({ built }) => built).map(({ name }) => name), ['text', 'read', 'write', 'commands', 'resume']);
  assert.equal(rightsProblem(BACKEND_RIGHTS), null);
  assert.deepEqual(optionsFor().map(({ name, values, note }) => [name, values, note.length > 0]), [['model', null, true], ['effort', ['low', 'medium', 'high', 'xhigh', 'max'], true]]);
});

test('a description names every part of the installation and no place of the machine', (t) => {
  const { base, start } = hostOf(t);
  const answer = describe(start(), [{ name: 'o', effect: 'none', title: 'x' }]);
  assert.deepEqual([answer.ok, answer.grants, answer.plugin, answer.operations, answer.guarantees], [true, 'nothing', { name: 'agy', version: '9.8.7' }, [{ name: 'o', effect: 'none' }], GUARANTEES]);
  const { limits, ...installation } = answer.installation;
  assert.deepEqual([installation, rightsProblem(limits)], [{ bound: true, kind: 'host', id: 'agy-agy-plugins', caller: `user-${USER}`, workspaces: ['project'], policyIsProtected: false, verdictDemanded: false }, null]);
  assert.ok(!JSON.stringify(answer).includes(base));
  // The terminal of this host is the one place where a notice was observed.
  const observed = describe({ ...start(), channels: ['repeated_progress'] }, []);
  assert.deepEqual([observed.host.notice.channels, answer.host.notice.channels], [['repeated_progress'], []]);
  assert.notEqual(observed.host.notice.promise, answer.host.notice.promise);
  const windows = { platform: 'win32', arch: 'x64' };
  const elsewhere = describe({ ...start({ system: windows }), confinement: confinementHere(windows) }, []);
  assert.deepEqual([elsewhere.system.confinement.status, elsewhere.system.confinement.code, elsewhere.abilities.some(({ available }) => available)], ['BLOCKED', 'confinement_unavailable', false]);
});

test('the known hole of a confinement is named on its system only', () => {
  const here = (platform) => describe({ ...situationAt({ args: [], env: {}, pluginRoot: PLUGIN_ROOT, user: USER, system: { platform, arch: 'x64' } }), confinement: confinementHere({ platform, arch: 'x64', exists: () => true }) }, []).system.confinement;
  assert.deepEqual([here('darwin').limits, here('linux').limits], [['A confined program can read the start arguments and the environment of other programs of the same user.'], []]);
  assert.deepEqual([here('darwin').status, here('linux').provider], ['NOT_RUN', 'bubblewrap']);
  assert.equal(confinementHere({ platform: 'linux', arch: 'x64', exists: () => false }).reason, 'bubblewrap is not installed');
  assert.equal(confinementHere({ platform: 'linux', arch: 'mips', exists: () => true }).ok, false);
});

const operate = (situation, name, input, port) => openOperations(situation, port)(name, input, { signal: new AbortController().signal, say: null });
const checker = (port) => (situation, fields, more = {}) => operate(situation, 'check', { request: rawRequest(fields) }, { ...port, ...more });

test('a check tells what a request would get and who receives what, and that it would start', async (t) => {
  const { base, start, dataRoot, port } = hostOf(t);
  const checked = checker(port);
  const before = everythingIn(base);
  const plain = await checked(start({ env: { ...hostEnv(dataRoot), CLAUDE_CODE_ENTRYPOINT: 'cli' } }));
  assert.deepEqual([plain.ok, plain.wouldStart, plain.wasStarted, plain.refusal, plain.grant.rights, plain.grant.tools], [true, true, false, null, { effective: NO_RIGHTS, omitted: [], needsApproval: [] }, []]);
  assert.deepEqual(plain.grant.recipients, [{ service: 'the model service of agy', receives: ['the task text'] }]);
  assert.deepEqual([plain.state.status, plain.state.write, plain.state.isPrepared, plain.state.protectedSince, plain.budget.space.used], ['PASSED', 'NOT_RUN', false, null, { bytes: 0, entries: 0 }]);
  assert.deepEqual([plain.backend.status, plain.execution.status, plain.execution.confinement.status, plain.gaps], ['NOT_RUN', 'NOT_RUN', 'NOT_RUN', ['No project folder is known, so only a task without files can be meant.']]);
  assert.match(plain.conversation, /^A new one/);
  const review = await checked(start(), { text: '', context: 'c', template: 'review', rights: { read: ['./'] } });
  assert.deepEqual([review.wouldStart, review.grant.tools], [true, ['read_file']]);
  assert.deepEqual(review.grant.recipients[0].receives, ['the task text', 'the context', 'the approved files that the agent reads', 'what changed in them, with their earlier content']);
  // What changes something needs a person, and this surface of the host is not known to ask one.
  for (const rights of [{ read: ['src/'], write: ['src/'] }, { read: ['src/'], commands: true }]) {
    const changing = await checked(start(), { rights, ...(rights.commands ? { commands: ['ls'] } : {}) });
    assert.deepEqual([changing.wouldStart, changing.refusal.code, changing.refusal.reason], [false, 'approval_required', `A person must approve: ${rights.commands ? 'commands' : 'write'}. Nobody can be asked on this host.`]);
  }
  assert.deepEqual(everythingIn(base), before);
});
const hostEnv = (dataRoot) => ({ CLAUDE_PLUGIN_DATA: dataRoot });

test('a check of a request that would be refused says why, and one without the form is refused itself', async (t) => {
  const { base, start, port } = hostOf(t);
  const checked = checker(port);
  const refused = (fields, more) => checked(start(), fields, more);
  const codeOf = async (fields, more) => (await refused(fields, more)).refusal?.code ?? null;
  const search = await refused({ rights: { webSearch: true } });
  assert.deepEqual([search.refusal.code, search.grant, search.wouldStart, search.gaps.includes('The request would be refused as it is.')], ['capability_unavailable', null, false, true]);
  assert.deepEqual([await codeOf({ require: ['something'] }), await codeOf({ require: ['confined', 'private_view'] })], ['capability_unavailable', null]);
  const resumed = await refused({ task: { id: 'task-1', attempt: 2 }, resume: 1 });
  assert.deepEqual([resumed.refusal.code, resumed.conversation], ['resume_unavailable', 'The one of attempt 1 cannot go on.']);
  // What a start needs from the machine is judged alike: the program, the sign-in, the way to show a notice, the start of this server.
  assert.equal(await codeOf({}, { env: { PATH: '', HOME: join(base, 'user') } }), 'agy_missing');
  assert.equal(await codeOf({}, { channels: {} }), 'notice_missing');
  assert.equal((await checked(start({ execArgv: [] }))).refusal.code, 'instance_unbound');
  // Where nothing confines a program, nothing is granted, exactly as at a start.
  const open = await checked(start({ confinement: confinementHere({ platform: 'linux', arch: 'x64', exists: () => false }) }), { rights: { read: ['./'] } });
  assert.deepEqual([open.refusal.code, open.grant, open.execution.confinement.status, open.gaps.includes('No confinement is there, so nothing can start.')], ['confinement_unavailable', null, 'BLOCKED', true]);
  assert.ok(!open.assumptions.includes('The confinement passes its self-check.') && search.assumptions.includes('The confinement passes its self-check.'));
  const unfit = await refused({ options: { effort: 'enormous' } });
  assert.deepEqual([unfit.ok, unfit.code], [false, 'unsupported_option']);
  const unknown = await operate(start(), 'check', { request: { ...rawRequest(), 'secret text': 1 } }, port);
  assert.equal(unknown.code, 'invalid_request');
  assert.ok(!JSON.stringify([await refused({ text: 'secret text', context: 'secret text' }), unknown]).includes('secret text'), 'no answer repeats a text of the caller');
});

test('a check looks at the state folder as it is, and reports its use', async (t) => {
  const { base, start, port } = hostOf(t);
  const checked = checker(port);
  const situation = start({ args: ['--instance', fileOf(base)] });
  signInAt(join(base, 'data'));
  assert.equal((await checked(situation)).state.isPrepared, false);
  const { state } = openState(situation.binding.instance, { workspaces: [], create: true, user: USER });
  const used = await checked(situation);
  assert.deepEqual([used.state.isPrepared, used.budget.space.used, used.budget.space.hints, used.budget.space.freeOnDisk > 0], [true, { bytes: 0, entries: 0 }, [], true]);
  assert.deepEqual([used.wouldStart, used.gaps], [true, ['No way to show a notice is known on this host.']]);
  // A damaged part of the state is no passed check.
  mkdirSync(join(state.folder, 'space'), { mode: 0o700 });
  writeFileSync(join(state.folder, 'space', 'junk'), '');
  const damaged = await checked(situation);
  assert.deepEqual([damaged.state.status, damaged.state.code, damaged.budget.space, damaged.gaps.includes('The state folder cannot be used.')], ['BLOCKED', 'state_unavailable', null, true]);
  const broken = await checked({ ...situation, workspaces: [join(base, 'data')] });
  assert.deepEqual([broken.state.status, broken.state.code, broken.refusal.code, broken.gaps.includes('The state folder cannot be used.')], ['BLOCKED', 'instance_unbound', 'instance_unbound', true]);
  const nobody = await checked(start({ args: [] }));
  assert.deepEqual([nobody.ok, nobody.state.status, nobody.refusal.code, nobody.gaps.includes('No project folder is known, so only a task without files can be meant.')], [true, 'BLOCKED', 'instance_unbound', true]);
});

test('of several projects the request names one, by a name and never by a path', async (t) => {
  const { base, start, port } = hostOf(t);
  const folders = ['one', 'two', 'other/two', 'three'].map((name) => join(base, 'projects', name));
  for (const folder of folders) mkdirSync(folder, { recursive: true });
  signInAt(join(base, 'data'));
  const codeOf = async (count, fields) => {
    const { wouldStart, refusal } = await checker(port)(start({ args: ['--instance', fileOf(base, { workspaces: folders.slice(0, count) })] }), fields);
    return wouldStart ? null : refusal.code;
  };
  const reading = { rights: { read: ['./'] } };
  assert.deepEqual([await codeOf(1, reading), await codeOf(2, {}), await codeOf(2, { rights: { read: [] } }), await codeOf(2, reading)], [null, null, null, 'invalid_request'], 'only a task with files has to name one');
  assert.deepEqual([await codeOf(2, { ...reading, workspace: 'two' }), await codeOf(1, { ...reading, workspace: 'two' }), await codeOf(3, { ...reading, workspace: 'two' })], [null, 'right_not_granted', 'invalid_request']);
});

test('a check counts what the installation declared at an earlier start, as a start does', async (t) => {
  const { base, start, port } = hostOf(t);
  const checked = checker(port);
  const situationWith = (limits) => start({ args: ['--instance', fileOf(base, { limits })] });
  const before = situationWith({ read: ['src/'] });
  signInAt(join(base, 'data'));
  const { state } = openState(before.binding.instance, { workspaces: [], create: true, user: USER });
  assert.equal(rememberLimits(state, before.binding.instance).ok, true);
  const widened = situationWith({ read: ['./'] });
  const wish = { rights: { read: ['docs/'] } };
  assert.deepEqual([(await checked(widened, wish)).refusal.code, (await checked(before, wish)).refusal.code], ['right_not_granted', 'right_not_granted']);
  assert.equal((await checked(widened, { rights: { read: ['src/'] } })).refusal, null);
  writeFileSync(join(state.folder, 'limits', 'strange'), '');
  assert.equal((await checked(widened)).refusal.code, 'state_integrity_unproven');
});

test('a verdict that the installation demands is named as missing, and a fitting one opens the way', async (t) => {
  const { base, start, port } = hostOf(t);
  const { publicKey, verdictOn } = signer();
  signInAt(join(base, 'data'));
  const demanding = start({ args: ['--instance', fileOf(base, { verdictKeys: [publicKey] })] });
  assert.equal((await checker(port)(demanding)).refusal.code, 'precondition_missing');
  assert.equal((await checker(port)(start({ args: ['--instance', fileOf(base)] }))).refusal, null);
  const input = { request: rawRequest() };
  const { form } = openTasks(demanding, port).plan(input);
  const verdict = verdictOn(form, { issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 });
  assert.equal((await operate(demanding, 'check', { ...input, verdict }, port)).refusal, null);
});

test('an operation takes exactly its form, and says for a host whether it changes something', async (t) => {
  const { start, port } = hostOf(t);
  const hints = Object.fromEntries(TOOLS.map(({ name, annotations }) => [name, [annotations.readOnlyHint, annotations.openWorldHint]]));
  assert.deepEqual(hints, { describe: [true, false], check: [true, false], start: [false, true], approve: [false, true], wait: [true, false], status: [true, false], result: [true, false], cancel: [false, false] });
  // The host asks a person about every call of this one tool. Claude Code takes no other value for it than a plain true.
  assert.deepEqual(TOOLS.filter(({ _meta }) => _meta !== undefined).map(({ name, _meta }) => [name, _meta]), [['approve', { 'anthropic/requiresUserInteraction': true }]]);
  assert.ok(TOOLS.every(({ annotations }) => annotations.destructiveHint === false && annotations.idempotentHint));
  const refusalOf = async (name, input) => { const { code, reason } = await operate(start(), name, input, port); return [code, reason]; };
  for (const input of [{ path: '/etc' }, [], null, 'x']) assert.deepEqual(await refusalOf('describe', input), ['invalid_request', 'This operation takes no input.'], JSON.stringify(input));
  for (const input of [{}, { request: rawRequest(), path: '/etc' }, null, { request: rawRequest(), verdict: 'passed' }]) assert.match((await refusalOf('check', input))[1], /^This operation takes only: request, verdict,/, JSON.stringify(input));
  const task = { id: 'task-1' };
  for (const [name, input] of [['check', { request: null }], ['wait', {}], ['wait', { task, seconds: 601 }], ['wait', { task, seconds: -1 }], ['wait', { task, seconds: 0.5 }], ['result', { task, part: 0 }], ['cancel', {}], ['cancel', { task: 'task-1' }], ['status', { task: { id: 7 } }], ['status', { task: { ...task, caller: 'x' } }]]) assert.equal((await refusalOf(name, input))[0], 'invalid_request', `${name} ${JSON.stringify(input)}`);
});

test('the version of the plugin is the one of its manifest', () => {
  const { version } = situationAt({ args: [], env: {}, pluginRoot: PLUGIN_ROOT, user: USER, system: MAC });
  assert.equal(version, JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin/plugin.json'), 'utf8')).version);
});
