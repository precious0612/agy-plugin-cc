// SPDX-License-Identifier: Apache-2.0
/** @file Checks what an installation tells about itself, what it tells before a submission, and from where it knows for whom it works. */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ABILITIES, BACKEND_RIGHTS, GUARANTEES, abilitiesFor } from '../plugins/agy/scripts/lib/abilities.mjs';
import { confinementHere } from '../plugins/agy/scripts/lib/confine.mjs';
import { describe } from '../plugins/agy/scripts/lib/discovery.mjs';
import { TOOLS, operate } from '../plugins/agy/scripts/lib/operations.mjs';
import { rememberLimits } from '../plugins/agy/scripts/lib/remembered-limits.mjs';
import { NO_RIGHTS, RIGHT_NAMES, rightsProblem } from '../plugins/agy/scripts/lib/rights.mjs';
import { situationAt } from '../plugins/agy/scripts/lib/server-start.mjs';
import { openState } from '../plugins/agy/scripts/lib/state-root.mjs';
import { rawRequest, signer } from './authorization-stage.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { USER, stageOf } from './instance-stage.mjs';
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
  const start = ({ confinement = CONFINED, ...fields } = {}) => ({ ...situationAt({ args: ['--host', 'claude'], env, pluginRoot, user: USER, system: MAC, ...fields }), confinement });
  return { base, dataRoot, pluginRoot, project, env, start };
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

test('the list of abilities covers every right once, says something about each, and nothing of it can be used yet', () => {
  assert.deepEqual(ABILITIES.map(({ name }) => name), ['text', ...RIGHT_NAMES, 'resume']);
  for (const { name, conditions, limits, built } of ABILITIES) assert.ok(conditions.length >= 2 && limits.length > 0 && !built, name);
  assert.equal(rightsProblem(BACKEND_RIGHTS), null);
});

test('a description names every part of the installation and no place of the machine', (t) => {
  const { base, start } = hostOf(t);
  const answer = describe(start(), [{ name: 'o', effect: 'none', title: 'x' }]);
  assert.deepEqual([answer.ok, answer.grants, answer.plugin, answer.operations, answer.guarantees], [true, 'nothing', { name: 'agy', version: '9.8.7' }, [{ name: 'o', effect: 'none' }], GUARANTEES]);
  const { limits, ...installation } = answer.installation;
  assert.deepEqual([installation, rightsProblem(limits)], [{ bound: true, kind: 'host', id: 'agy-agy-plugins', caller: `user-${USER}`, workspaces: 1, policyIsProtected: false, verdictDemanded: false }, null]);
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

const checked = (situation, fields) => operate(situation, 'check', { request: rawRequest(fields) });

test('a check tells what a request would get, who receives what, and what is missing', (t) => {
  const { start, dataRoot } = hostOf(t);
  const before = everythingIn(dataRoot);
  const plain = checked(start());
  assert.deepEqual([plain.ok, plain.wouldStart, plain.refusal, plain.grant.rights, plain.grant.tools], [true, false, null, { effective: NO_RIGHTS, omitted: [], needsApproval: [] }, []]);
  assert.deepEqual(plain.grant.recipients, [{ service: 'the model service of agy', receives: ['the task text'] }]);
  assert.deepEqual([plain.state.status, plain.state.write, plain.state.isPrepared, plain.state.protectedSince, plain.budget.space], ['PASSED', 'NOT_RUN', false, null, null]);
  assert.deepEqual([plain.backend.status, plain.execution.status, plain.execution.confinement.status], ['NOT_RUN', 'BLOCKED', 'NOT_RUN']);
  assert.match(plain.conversation, /^A new one/);
  const wide = checked(start(), { context: 'c', rights: { read: ['./'], write: ['src/'], commands: true } });
  assert.deepEqual([wide.grant.rights.needsApproval, wide.grant.tools], [['write', 'commands'], ['read_file', 'write_file', 'run_command']]);
  assert.deepEqual(wide.grant.recipients[0].receives, ['the task text', 'the context', 'the approved files that the agent reads']);
  assert.ok(wide.gaps.includes('An approval is needed, and this version has no operation that takes one.') && !plain.gaps.includes('An approval is needed, and this version has no operation that takes one.'));
  assert.deepEqual(everythingIn(dataRoot), before);
});

test('a check of a request that would be refused says why, and one without the form is refused itself', (t) => {
  const { start } = hostOf(t);
  const refused = (fields) => checked(start(), fields);
  assert.deepEqual([refused({ rights: { webSearch: true } }).refusal.code, refused({ rights: { webSearch: true } }).grant], ['capability_unavailable', null]);
  assert.ok(refused({ rights: { webSearch: true } }).gaps.includes('The request is refused as it is.'));
  assert.equal(refused({ require: ['something'] }).refusal.code, 'capability_unavailable');
  assert.equal(refused({ require: ['confined', 'private_view'] }).refusal, null);
  assert.deepEqual([refused({ resume: { job: 'j' } }).refusal.code, refused({ resume: { job: 'j' } }).conversation], ['resume_unavailable', 'The named job was not looked up, so whether its conversation can go on is not known.']);
  // Where nothing confines a program, nothing is granted, exactly as at a start.
  const open = checked(start({ confinement: confinementHere({ platform: 'linux', arch: 'x64', exists: () => false }) }), { rights: { read: ['./'] } });
  assert.deepEqual([open.refusal.code, open.grant, open.execution.confinement.status, open.gaps.includes('No confinement is there, so nothing can start.')], ['confinement_unavailable', null, 'BLOCKED', true]);
  assert.ok(!open.assumptions.includes('The confinement passes its self-check.') && refused({}).assumptions.includes('The confinement passes its self-check.'));
  assert.deepEqual([refused({ options: { model: 'x' } }).ok, refused({ options: { model: 'x' } }).code], [false, 'unsupported_option']);
  assert.equal(operate(start(), 'check', { request: { ...rawRequest(), secretField: 'secret text' } }).code, 'invalid_request');
  assert.ok(!JSON.stringify([refused({ text: 'secret text', context: 'secret text' }), operate(start(), 'check', { request: { ...rawRequest(), 'secret text': 1 } })]).includes('secret text'), 'no answer repeats a text of the caller');
});

test('a check looks at the state folder as it is, and reports its use', (t) => {
  const { base, start, project } = hostOf(t);
  const situation = start({ args: ['--instance', fileOf(base)] });
  assert.equal(checked(situation).state.isPrepared, false);
  const { state } = openState(situation.binding.instance, { workspaces: [], create: true, user: USER });
  const used = checked(situation);
  assert.deepEqual([used.state.isPrepared, used.budget.space.used, used.budget.space.hints, used.budget.space.freeOnDisk > 0], [true, { bytes: 0, entries: 0 }, [], true]);
  assert.deepEqual(used.gaps, ['This version has no operation that starts a task.', 'No way to show a notice is known on this host.']);
  // A damaged part of the state is no passed check.
  mkdirSync(join(state.folder, 'space'), { mode: 0o700 });
  writeFileSync(join(state.folder, 'space', 'junk'), '');
  const damaged = checked(situation);
  assert.deepEqual([damaged.state.status, damaged.state.code, damaged.budget.space, damaged.gaps.includes('The state folder cannot be used.')], ['BLOCKED', 'state_unavailable', null, true]);
  const broken = checked({ ...situation, workspaces: [join(base, 'data')] });
  assert.deepEqual([broken.state.status, broken.state.code, broken.refusal, broken.gaps.includes('The state folder cannot be used.')], ['BLOCKED', 'instance_unbound', null, true]);
  assert.ok(checked({ ...situation, channels: ['repeated_progress'] }).gaps.every((gap) => !gap.startsWith('No way to show a notice')));
  assert.ok(checked({ ...situation, workspaces: [project, base] }).gaps.some((gap) => gap.startsWith('The installation serves 2 workspaces')));
  const nobody = checked(start({ args: [] }));
  assert.deepEqual([nobody.ok, nobody.state.status, nobody.refusal.code, nobody.gaps.at(-1)], [true, 'BLOCKED', 'instance_unbound', 'No workspace is known, so only a task without files can be meant.']);
});

test('a check counts what the installation declared at an earlier start, as a start does', (t) => {
  const { base, start } = hostOf(t);
  const situationWith = (limits) => start({ args: ['--instance', fileOf(base, { limits })] });
  const before = situationWith({ read: ['src/'] });
  const { state } = openState(before.binding.instance, { workspaces: [], create: true, user: USER });
  assert.equal(rememberLimits(state, before.binding.instance).ok, true);
  const widened = situationWith({ read: ['./'] });
  const wish = { rights: { read: ['docs/'] } };
  assert.equal(checked(widened, wish).refusal.code, checked(before, wish).refusal.code);
  assert.equal(checked(widened, { rights: { read: ['src/'] } }).refusal, null);
  writeFileSync(join(state.folder, 'limits', 'strange'), '');
  assert.equal(checked(widened).refusal.code, 'state_integrity_unproven');
});

test('a verdict that the installation demands is named as missing', (t) => {
  const { base, start } = hostOf(t);
  const isNamed = (fields) => checked(start({ args: ['--instance', fileOf(base, fields)] })).gaps.some((gap) => gap.startsWith('The installation demands a signed verdict'));
  assert.deepEqual([isNamed({ verdictKeys: [signer().publicKey] }), isNamed({})], [true, false]);
});

test('an operation takes exactly its form', (t) => {
  const { start } = hostOf(t);
  assert.deepEqual(TOOLS.map(({ name, annotations }) => [name, annotations]), ['describe', 'check'].map((name) => [name, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }]));
  for (const input of [{ path: '/etc' }, [], null, 'x']) assert.deepEqual([operate(start(), 'describe', input).code, operate(start(), 'describe', input).reason], ['invalid_request', 'This operation takes no input.'], JSON.stringify(input));
  for (const input of [{}, { request: rawRequest(), path: '/etc' }, null]) assert.equal(operate(start(), 'check', input).reason, 'This operation takes exactly: request.');
  assert.equal(operate(start(), 'check', { request: null }).code, 'invalid_request');
});

test('the version of the plugin is the one of its manifest', () => {
  const { version } = situationAt({ args: [], env: {}, pluginRoot: PLUGIN_ROOT, user: USER, system: MAC });
  assert.equal(version, JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin/plugin.json'), 'utf8')).version);
});
