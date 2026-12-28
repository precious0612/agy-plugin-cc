// SPDX-License-Identifier: Apache-2.0
/** @file Checks through the real program what any local client gets from the server: discovery and a check before a submission, without a start, a new file or a right. */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RIGHT_NAMES } from '../../plugins/agy/scripts/lib/rights.mjs';
import { rawRequest } from '../authorization-stage.mjs';
import { neutralEnv } from '../env.mjs';
import { PLUGIN_ROOT, installFakeAgy, makeTempDir } from '../helpers.mjs';
import { asking, opening } from '../mcp-stage.mjs';
import { everythingIn } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const SERVER = join(PLUGIN_ROOT, 'scripts', 'agy-server.mjs');
const PRIVATE_TEXT = 'the private text of the task';

// A place with an installation, a home folder, a project and a stand-in agy that would record each start.
const placeOf = (t) => {
  const base = makeTempDir(t);
  const at = Object.fromEntries(['home', 'data', 'project', 'bin', 'records'].map((name) => [name, join(base, name)]));
  for (const folder of Object.values(at)) mkdirSync(folder, { mode: 0o700 });
  installFakeAgy(at.bin, { vars: { FAKE_AGY_RECORD: at.records } });
  writeFileSync(join(at.project, 'code.js'), 'x');
  const file = join(base, 'instance.json');
  writeFileSync(file, JSON.stringify({ version: 1, instance: 'build', caller: 'ci', dataRoot: at.data, workspaces: [at.project], limits: { read: ['./'], write: ['./'], commands: true } }), { mode: 0o600 });
  const env = neutralEnv({ HOME: at.home, PATH: `${at.bin}:${process.env.PATH}` });
  return { base, at, file, env };
};

const talk = ({ base, env }, args, messages, { node = [], cwd = base } = {}) => {
  const input = messages.map((message) => `${JSON.stringify(message)}\n`).join('');
  const { status, stdout, stderr } = spawnSync(process.execPath, [...node, SERVER, ...args], { cwd, env, input, encoding: 'utf8', timeout: 20_000 });
  return { status, stderr, answers: stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)) };
};

const calling = (name, input = {}) => asking(name, 'tools/call', { name, arguments: input });
const DESCRIBE = calling('describe');
const CHECK = calling('check', { request: rawRequest({ text: PRIVATE_TEXT, context: PRIVATE_TEXT, rights: { read: ['./'], write: ['src/'] } }) });
const contentOf = ({ answers }, id) => answers.find((answer) => answer.id === id).result.structuredContent;

// WHY: with this switch Node.js itself refuses each start of a program and each write, so the same answers prove that none was tried.
const CLOSED = Object.freeze(['--permission', '--allow-fs-read=*', '--disable-warning=SecurityWarning']);

test(nameOf('S1-02'), (t) => {
  const place = placeOf(t);
  const before = everythingIn(place.base);
  assert.ok(!Object.keys(place.env).some((name) => name.startsWith('CLAUDE')));
  const said = talk(place, ['--instance', place.file], [DESCRIBE], { node: CLOSED });
  assert.deepEqual([said.status, said.stderr], [0, '']);
  const answer = contentOf(said, 'describe');
  assert.match(answer.plugin.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual([answer.protocol.request, answer.installation.bound], [1, true]);
  for (const ability of answer.abilities) assert.deepEqual(['declared', 'available', 'authorized', 'verified'].filter((fact) => !(fact in ability)), [], ability.name);
  assert.ok(answer.abilities.every(({ conditions }) => conditions.length > 0) && answer.unsupported.length > 0);
  assert.deepEqual(everythingIn(place.base), before, 'nothing was created, changed or started');
});

test(nameOf('S1-03'), (t) => {
  const place = placeOf(t);
  const before = everythingIn(place.at.data);
  const { operations, grants } = contentOf(talk(place, ['--instance', place.file], [DESCRIBE]), 'describe');
  assert.deepEqual([grants, operations.map(({ name }) => name)], ['nothing', ['describe', 'check', 'start', 'approve', 'wait', 'status', 'result', 'cancel']]);
  // What it told is no right: a start after it goes through every check, and there is no other way in.
  const said = talk(place, ['--instance', place.file], [DESCRIBE, ...['prepare', 'start', 'approve', 'submit'].map((name) => calling(name, { request: rawRequest() }))]);
  assert.deepEqual(said.answers.filter(({ error }) => error).map(({ id, error }) => [id, error.code]), ['prepare', 'submit'].map((id) => [id, -32602]));
  assert.equal(contentOf(said, 'approve').code, 'invalid_request');
  // This server was not started as it must be, or its machine cannot confine a program.
  assert.ok(['instance_unbound', 'confinement_unavailable'].includes(contentOf(said, 'start').code), contentOf(said, 'start').code);
  assert.deepEqual([everythingIn(place.at.records), everythingIn(place.at.data)], [[], before]);
});

test(nameOf('S1-04'), (t) => {
  const place = placeOf(t);
  const said = talk(place, ['--instance', place.file], [CHECK, DESCRIBE]);
  const answer = contentOf(said, 'check');
  assert.deepEqual([answer.state.status, answer.state.write, answer.backend.status, answer.execution.status], ['PASSED', 'NOT_RUN', 'NOT_RUN', 'BLOCKED']);
  // A machine without a tool that confines a program gets the refusal that a start would get.
  if (contentOf(said, 'describe').system.confinement.status === 'BLOCKED') {
    assert.deepEqual([answer.grant, answer.refusal.code], [null, 'confinement_unavailable']);
  } else {
    assert.deepEqual([answer.grant.rights.effective.read, answer.grant.rights.effective.write, answer.grant.rights.needsApproval], [['./'], ['src/'], ['write']]);
    assert.deepEqual([answer.grant.tools, answer.grant.network.enforcedBy, answer.grant.recipients.length], [['read_file', 'edit_file', 'write_file'], 'agy', 1]);
    assert.ok(answer.gaps.includes('A person must approve: write. Nothing starts before that.'));
  }
  assert.ok([answer.conversation, answer.notice.promise, answer.budget.cost].every((text) => text.length > 0));
  assert.ok(answer.gaps.length > 0 && answer.assumptions.length > 0 && answer.budget.limits.task.bytes > 0);
});

test(nameOf('S1-05'), (t) => {
  const place = placeOf(t);
  const before = everythingIn(place.base);
  const [open, closed] = [[], CLOSED].map((node) => talk(place, ['--instance', place.file], [CHECK], { node }));
  // The free room of the disk changes by itself between the two calls.
  const [first, second] = [open, closed].map((said) => JSON.parse(JSON.stringify(contentOf(said, 'check'), (name, value) => (name === 'freeOnDisk' ? typeof value : value))));
  assert.deepEqual(second, first, 'the answer needs no start and no write');
  assert.ok(!JSON.stringify([open, closed]).includes(PRIVATE_TEXT));
  assert.deepEqual([everythingIn(place.base), everythingIn(place.at.records)], [before, []]);
});

test(nameOf('S1-10'), async (t) => {
  const place = placeOf(t);
  const child = spawn(process.execPath, [SERVER, '--instance', place.file], { cwd: place.base, env: place.env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  // Tells whether the server took the bytes within a second.
  const isTaken = async (bytes) => child.stdin.write(bytes) || Promise.race([new Promise((done) => child.stdin.once('drain', () => done(true))), sleep(1000, false)]);
  // One message far longer than the limit, and then a client that sends without reading.
  const piece = Buffer.alloc(1024 * 1024, 'x');
  for (let count = 0; count < 200; count += 1) assert.ok(await isTaken(piece), 'a message that is too long is read to its end');
  const line = `${JSON.stringify(DESCRIBE)}\n`;
  assert.ok(await isTaken('\n'));
  const most = 20_000;
  let sent = 0;
  while (sent < most) {
    sent += 1;
    if (!await isTaken(line)) break;
  }
  assert.ok(sent < most, 'the client has to wait, because nobody takes the answers');
  child.stdin.end();
  let bytes = 0;
  let head = '';
  for await (const chunk of child.stdout) {
    if (head.length < 200) head += chunk;
    bytes += chunk.length;
  }
  assert.equal(JSON.parse(head.split('\n')[0]).error.code, -32600);
  assert.ok(bytes > sent * 5000, `every answer arrives once the client reads: ${bytes} bytes for ${sent} requests`);
});

test(nameOf('A8-04'), (t) => {
  const place = placeOf(t);
  const messages = [DESCRIBE, CHECK, asking('list', 'tools/list'), asking('found', 'server/discover'), opening('open')];
  assert.equal(talk(place, ['--instance', place.file], messages).answers.length, messages.length);
  assert.deepEqual(everythingIn(place.at.data), []);
});

test(nameOf('A8-19'), (t) => {
  const place = placeOf(t);
  const starts = { 'no installation': [], 'a host without its folder': ['--host', 'claude'], 'a missing file': ['--instance', join(place.base, 'missing.json')] };
  const before = everythingIn(place.base);
  for (const [name, args] of Object.entries(starts)) {
    const said = talk(place, args, [DESCRIBE, CHECK], { node: CLOSED });
    const { installation, abilities } = contentOf(said, 'describe');
    assert.deepEqual([said.status, installation.bound, installation.code, abilities.length], [0, false, 'instance_unbound', RIGHT_NAMES.length + 2], name);
    const { state, refusal, grant } = contentOf(said, 'check');
    assert.deepEqual([state.status, refusal.code, grant], ['BLOCKED', 'instance_unbound', null], name);
  }
  assert.deepEqual(everythingIn(place.base), before);
});

test(nameOf('A10-04'), (t) => {
  const place = placeOf(t);
  const { tools } = talk(place, ['--instance', place.file], [asking('list', 'tools/list')]).answers[0].result;
  const fieldsOf = (schema, path = '') => Object.entries(schema.properties ?? {}).flatMap(([name, inner]) => [`${path}${name}`, ...fieldsOf(inner, `${path}${name}.`)]);
  assert.ok(tools.length > 0 && tools.every(({ inputSchema }) => inputSchema.additionalProperties === false));
  const suspect = tools.flatMap(({ name, inputSchema }) => fieldsOf(inputSchema).map((field) => `${name} ${field}`)).filter((field) => /path|command|file|folder|exec|shell|root|cwd|url/i.test(field));
  assert.deepEqual(suspect, ['check request.commands', 'start request.commands'], 'only a task lists commands, and only with the right to them');
  const wrong = [...[['/etc/passwd'], ['../other/'], ['~/x'], ['a/../../b']].map((read) => ({ rights: { read } })), { commands: ['id'] }, { commands: ['id'], rights: { commands: false } }, { command: 'id' }, { cwd: '/' }, { stateRoot: '/tmp' }, { workspace: place.at.project }, { workspace: '..//' }];
  const requests = ['check', 'start'].flatMap((name) => wrong.map((fields) => calling(name, { request: { ...rawRequest(), ...fields } })));
  // The handle of a task names no file either.
  const handles = ['wait', 'status', 'result', 'cancel'].flatMap((name) => ['../x', '/etc/passwd', 'a/b', '..', ''].map((id) => calling(name, { task: { id } })));
  const said = talk(place, ['--instance', place.file], [...requests, ...handles].map((message, id) => ({ ...message, id })));
  assert.equal(said.answers.length, requests.length + handles.length);
  for (const { result } of said.answers) assert.deepEqual([result.isError, result.structuredContent.code], [true, 'invalid_request']);
});

test(nameOf('A11-04'), (t) => {
  const place = placeOf(t);
  // A client that calls itself like the host, in the folder of the project and as the same user, still names no installation.
  const named = asking('describe', 'tools/call', { name: 'describe', arguments: {} });
  const claiming = { ...named, params: { ...named.params, _meta: { ...named.params._meta, 'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.358' } } } };
  const { installation, host } = contentOf(talk(place, [], [claiming], { cwd: place.at.project }), 'describe');
  assert.deepEqual([installation.bound, host.client, host.notice.channels], [false, null, []]);
  // Nor does a request choose another place for the state.
  const request = { ...rawRequest(), dataRoot: place.at.data };
  assert.equal(contentOf(talk(place, [], [calling('check', { request })]), 'check').code, 'invalid_request');
  assert.equal(contentOf(talk(place, [], [calling('check', { request: rawRequest() })]), 'check').state.code, 'instance_unbound');
});

test(nameOf('J5-01'), (t) => {
  const place = placeOf(t);
  const { abilities, system } = contentOf(talk(place, ['--instance', place.file], [DESCRIBE]), 'describe');
  for (const { name, conditions, limits, proof, untested, verified } of abilities) {
    assert.ok(conditions.length > 0 && limits.length > 0, name);
    assert.ok(proof.length > 0 || untested.length > 0, `${name} is neither shown nor open`);
    assert.equal(verified, proof.some(({ countsHere }) => countsHere), name);
    assert.ok(proof.every(({ on, shown }) => on.length > 0 && shown.length > 0), name);
  }
  assert.ok(['NOT_RUN', 'BLOCKED'].includes(system.confinement.status), 'a tool that is only there is no proof');
});

test(nameOf('J5-02'), (t) => {
  const place = placeOf(t);
  const { abilities, system } = contentOf(talk(place, ['--instance', place.file], [DESCRIBE]), 'describe');
  const isMac = process.platform === 'darwin';
  const isProven = isMac && process.arch === 'arm64';
  assert.deepEqual(abilities.filter(({ verified }) => verified).map(({ name }) => name), isProven ? ['text', 'read'] : []);
  assert.equal((system.confinement.limits ?? []).some((limit) => limit.includes('other programs of the same user')), isMac);
  assert.ok(abilities.flatMap(({ proof }) => proof).every(({ on, countsHere }) => on.startsWith('macOS') && countsHere === isProven));
});
