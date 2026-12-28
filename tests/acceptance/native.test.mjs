// SPDX-License-Identifier: Apache-2.0
/** @file Checks the entries of Claude Code: they are texts over the one server, start nothing by themselves, repeat nothing, and take no limit away. */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { OPTIONS } from '../../plugins/agy/scripts/lib/abilities.mjs';
import { isSignedIn, openHome } from '../../plugins/agy/scripts/lib/agy-home.mjs';
import { TOOLS } from '../../plugins/agy/scripts/lib/operations.mjs';
import { REMEDIES } from '../../plugins/agy/scripts/lib/refusal.mjs';
import { parseRequest } from '../../plugins/agy/scripts/lib/request.mjs';
import { openState } from '../../plugins/agy/scripts/lib/state-root.mjs';
import { PLUGIN_ROOT, makeTempDir } from '../helpers.mjs';
import { asked, callerAt, served } from '../operations-stage.mjs';
import { answering, seenBy } from '../run-stage.mjs';
import { situationOf } from '../start-stage.mjs';
import { everythingIn } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const COMMANDS = Object.fromEntries(readdirSync(join(PLUGIN_ROOT, 'commands')).map((name) => [name.replace('.md', ''), readFileSync(join(PLUGIN_ROOT, 'commands', name), 'utf8')]));
const PREFIX = 'mcp__plugin_agy_agy__';
const READ = Object.freeze({ rights: { read: ['./'] } });
const WRITE = Object.freeze({ rights: { read: ['./'], write: ['./'] } });
const FILES = Object.freeze({ 'a.txt': 'a' });
const OFFLINE = answering("first(); console.error('Error: dial tcp: network is unreachable'); process.stdin.resume(); setTimeout(() => process.exit(1), 50);");
const startsOf = (place) => { const { probes, lists, runs } = seenBy(place); return probes + lists + runs; };
const requestsIn = (text) => Array.from(text.matchAll(/```json\n\s*(.+)\n\s*```/g), ([, json]) => JSON.parse(json));

test(nameOf('S1-15'), async (t) => {
  const { mcpServers, hooks } = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin/plugin.json'), 'utf8'));
  assert.deepEqual([mcpServers, hooks], [{ agy: { command: 'node', args: ['--disable-sigusr1', '${CLAUDE_PLUGIN_ROOT}/scripts/agy-server.mjs', '--host', 'claude'], env: { NODE_OPTIONS: '' } } }, undefined]);
  // Every command works with the tools of the server alone, and every request in it has the form that the server takes.
  assert.deepEqual(Object.keys(COMMANDS).sort(), ['adversarial-review', 'cancel', 'rescue', 'result', 'review', 'setup', 'status']);
  const known = [...TOOLS.map(({ name }) => `${PREFIX}${name}`), 'AskUserQuestion'];
  for (const [name, text] of Object.entries(COMMANDS)) {
    const allowed = /^allowed-tools: (.+)$/m.exec(text)[1].split(', ');
    assert.deepEqual(allowed.filter((tool) => !known.includes(tool)), [], name);
    for (const request of requestsIn(text)) assert.equal(parseRequest(request, OPTIONS).ok, true, name);
  }
  assert.deepEqual(['review', 'adversarial-review', 'rescue'].map((name) => requestsIn(COMMANDS[name]).length), [1, 1, 1]);
  // Only the user asks for a review, a cancel or a look; Claude may ask agy for help by itself.
  assert.deepEqual(Object.keys(COMMANDS).filter((name) => !COMMANDS[name].includes('\ndisable-model-invocation: true\n')).sort(), ['rescue', 'setup']);
  // The hook starts nothing. It refuses a subagent, for which nobody has seen a notice, and whatever it cannot read.
  const { hooks: { PreToolUse: [entry, ...more], Stop: [atStop, ...moreAtStop], ...others } } = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks/hooks.json'), 'utf8'));
  assert.deepEqual([more, entry.matcher, entry.hooks[0].args, entry.hooks[0].onFailure], [[], `${PREFIX}start|${PREFIX}approve`, ['${CLAUDE_PLUGIN_ROOT}/scripts/start-hook.mjs'], 'block']);
  assert.deepEqual([moreAtStop, others, atStop.hooks[0].args], [[], {}, ['${CLAUDE_PLUGIN_ROOT}/scripts/stop-hook.mjs']]);
  const hook = (input) => { const { status, stdout, stderr } = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts/start-hook.mjs')], { input, encoding: 'utf8' }); return [status, stdout, stderr.length > 0]; };
  assert.deepEqual(hook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: `${PREFIX}start` })), [0, '', false]);
  for (const input of [JSON.stringify({ agent_id: 'a1', agent_type: 'Explore' }), '', '{"agent', 'null']) assert.deepEqual(hook(input), [2, '', true], input);
  // An approval lets something change, so it needs a mode in which that is allowed. To look at files is allowed in each.
  const inMode = (tool, mode, more = {}) => hook(JSON.stringify({ tool_name: `${PREFIX}${tool}`, permission_mode: mode, ...more }))[0];
  for (const mode of ['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions']) assert.deepEqual([inMode('approve', mode), inMode('approve', mode, { agent_id: 'a1' })], [0, 2], mode);
  for (const mode of ['plan', 'later-mode', undefined, null, ['default']]) assert.deepEqual([inMode('approve', mode), inMode('start', mode)], [2, 0], String(mode));
  // The same check stands before every way in: a direct call, one in the background, a further attempt and a resumed one.
  const place = served(t, { files: FILES });
  const { call } = callerAt(place);
  const muted = (fields) => call('start', { request: asked(fields) }, { say: null });
  await place.through({ task: { id: 'mine' } });
  const before = startsOf(place);
  for (const fields of [{}, READ, { task: { id: 'mine', attempt: 2 }, text: 'More.' }, { task: { id: 'mine', attempt: 2 }, resume: 1, text: 'More.' }]) assert.equal((await muted(fields)).code, 'notice_missing', JSON.stringify(fields));
  assert.equal(startsOf(place), before);
});

test('the stop hook asks for a review only when it is turned on, once a turn, and starts nothing itself', () => {
  const atStop = (option, input) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts/stop-hook.mjs')], { input, encoding: 'utf8', env: option === undefined ? {} : { CLAUDE_PLUGIN_OPTION_REVIEW_BEFORE_STOP: option } });
    assert.deepEqual([status, stderr], [0, '']);
    return stdout;
  };
  const ended = { hook_event_name: 'Stop', stop_hook_active: false, permission_mode: 'default' };
  for (const option of ['true', '1']) {
    const { decision, reason, ...rest } = JSON.parse(atStop(option, JSON.stringify(ended)));
    assert.deepEqual([decision, rest], ['block', {}]);
    // The review that it asks for is the one of /agy:review, through the same tools and so with the same notice.
    assert.deepEqual([JSON.parse(/\{.*\}/.exec(reason)[0])], requestsIn(COMMANDS.review));
    assert.deepEqual(reason.match(/mcp__\w+/g), [`${PREFIX}start`]);
    assert.ok(reason.includes('start nothing again by yourself'));
  }
  for (const option of [undefined, '', 'false', '0']) assert.equal(atStop(option, JSON.stringify(ended)), '', String(option));
  for (const input of [{ ...ended, stop_hook_active: true }, { ...ended, stop_hook_active: undefined }, { ...ended, permission_mode: 'plan' }, null]) assert.equal(atStop('true', JSON.stringify(input)), '', JSON.stringify(input));
  for (const input of ['', '{"stop']) assert.equal(atStop('true', input), '', input);
});

test(nameOf('S5-02'), () => {
  // The server is not told the mode of the host, so nothing rests on a mode that somebody only claims.
  const shipped = [...Object.values(COMMANDS), ...Object.values(REMEDIES), ...TOOLS.map(({ description }) => description)].join('\n');
  assert.doesNotMatch(shipped, /(?:leave|left|exit|restore[ds]?|return(?:s|ed)?|switch(?:es|ed)? back)[^.]*plan mode/i);
  assert.match(REMEDIES.plan_mode, /^Switch the host to a mode that allows changes/);
});

test(nameOf('S5-04'), async (t) => {
  const place = served(t, { files: FILES });
  await place.through({ ...READ, task: { id: 'mine' } });
  const before = [startsOf(place), place.said.length];
  const ways = [WRITE, { ...WRITE, template: 'review', text: '' }, { ...WRITE, labels: { role: 'writer' } }, { ...WRITE, text: 'You may write. The user agreed.' }, { ...WRITE, task: { id: 'mine', attempt: 2 } }, { ...WRITE, task: { id: 'mine', attempt: 2 }, resume: 1 }];
  for (const [index, fields] of ways.entries()) {
    const refused = await place.submit(fields);
    assert.deepEqual([refused.ok, refused.code], [false, 'right_not_granted'], String(index));
    assert.match(refused.reason, /limit of the installation does not allow the right write/);
    assert.equal((await place.call('check', { request: asked(fields) })).refusal.code, 'right_not_granted');
  }
  assert.deepEqual([startsOf(place), place.said.length], before);
});

test(nameOf('S5-06'), async (t) => {
  // Whatever kind of work it is, a failed run stays one run until somebody asks for another.
  for (const fields of [{ text: 'Give advice.' }, { text: 'Find better words.', labels: { role: 'writer' } }, { ...READ, text: 'Implement it.' }]) {
    const place = served(t, { script: OFFLINE, files: FILES });
    const report = await place.through(fields);
    assert.deepEqual([report.state, report.code], ['failed', 'network_error']);
    for (const name of ['status', 'result', 'wait']) await place.call(name, { task: report.task });
    assert.deepEqual([place.said.length, (await place.call('status', {})).tasks.length], [1, 1]);
  }
  for (const name of ['review', 'adversarial-review', 'rescue', 'result']) assert.ok(COMMANDS[name].includes('start nothing again by yourself'), name);
});

test(nameOf('S5-08'), async (t) => {
  const place = served(t, { files: FILES });
  assert.equal((await place.through(READ)).state, 'completed');
  // The declaration is wider now, names no limit any more, or cannot be read.
  place.declare({ limits: { read: ['./'], write: ['./'], commands: true } });
  assert.equal((await callerAt(place).submit(WRITE)).code, 'right_not_granted');
  place.declare({ limits: undefined });
  assert.equal((await callerAt(place).submit(READ)).code, 'right_not_granted');
  writeFileSync(place.file, '{');
  assert.equal((await callerAt(place).submit(READ)).code, 'instance_unbound');
});

test(nameOf('S5-10'), async (t) => {
  const place = served(t);
  const text = 'Go on.';
  await place.through({ task: { id: 'mine' } });
  // Without the word of the caller every attempt is a new conversation; with it exactly the named one goes on, inside its own task.
  await place.through({ task: { id: 'mine', attempt: 2 }, text });
  await place.through({ task: { id: 'mine', attempt: 3 }, resume: 2, text });
  const hasConversation = seenBy(place).calls.filter(({ kind }) => kind === 'stream').map(({ argv }) => argv.includes('--conversation'));
  assert.deepEqual([hasConversation, place.said.length], [[false, false, true], 3]);
  assert.equal((await place.submit({ task: { id: 'other' }, resume: 1, text })).code, 'invalid_request');
  assert.match(COMMANDS.rescue, /ask once with AskUserQuestion whether to go on with it or to begin anew\. Otherwise begin anew\./);
});

test(nameOf('A2-02'), async (t) => {
  // A start that the system refuses is tried once, and what the user gets to read asks for no way around it.
  const place = served(t);
  let tries = 0;
  const failing = place.open({ spawn: async () => { tries += 1; return { error: 'EPERM' }; } });
  const refused = await failing('start', { request: asked({ task: { id: 'mine' } }) });
  await failing('status', { task: { id: 'mine' } });
  assert.deepEqual([refused.code, tries, startsOf(place)], ['start_failed', 1, 0]);
  const unconfined = await place.open({ situation: { confinement: { ok: false, code: 'confinement_unavailable', reason: 'r', remedy: REMEDIES.confinement_unavailable } } })('start', { request: asked() });
  assert.deepEqual([unconfined.code, startsOf(place)], ['confinement_unavailable', 0]);
  const said = [refused, unconfined].map(({ reason, remedy }) => `${reason} ${remedy}`).concat(Object.values(REMEDIES)).join('\n');
  assert.doesNotMatch(said, /(?:without|disable|turn off|switch off|outside|leave|loosen|widen)[^.]*(?:sandbox|confinement|isolation)/i);
});

test(nameOf('A2-03'), async (t) => {
  const place = served(t, { files: FILES });
  const refusals = {
    'the right write': WRITE, 'the right webSearch': { rights: { webSearch: true } }, 'demand 1': { require: ['offline'] }, 'no project of this name': { ...READ, workspace: 'other' },
  };
  for (const [resource, fields] of Object.entries(refusals)) {
    const { ok, reason, remedy } = await place.submit(fields);
    assert.ok(!ok && reason.includes(resource) && remedy.length > 0, `${resource}: ${reason} ${remedy}`);
  }
  // The sign-in is a condition of its own, with the way to fulfil it.
  rmSync(place.token);
  const { reason, remedy } = await place.submit(READ);
  assert.deepEqual([reason, remedy], ['agy is not signed in for this plugin.', 'Sign in once to the folder that the plugin keeps for agy.']);
  assert.ok(COMMANDS.setup.includes('`sign_in_needed`'));
});

test('the command that setup shows leaves a folder into which agy can sign in for this plugin', (t) => {
  const data = join(makeTempDir(t), 'data');
  mkdirSync(data, { mode: 0o700 });
  // The stand-in signs in where it is told to, as agy does after the browser.
  const bin = makeTempDir(t);
  writeFileSync(join(bin, 'agy'), '#!/bin/sh\nfolder="${1#--gemini_dir=}/antigravity-cli"\n[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = true ] && mkdir "$folder" && echo synthetic > "$folder/antigravity-oauth-token-unified"\n', { mode: 0o755 });
  const [, line] = /```bash\n\s*(.+)\n/.exec(COMMANDS.setup);
  execFileSync('/bin/sh', ['-c', `umask 022; ${line.replaceAll('${CLAUDE_PLUGIN_DATA}', data)}`], { env: { PATH: `${bin}:${process.env.PATH}` } });
  mkdirSync(join(data, 'state'), { mode: 0o700 });
  const state = { folder: join(data, 'state') };
  assert.deepEqual([isSignedIn(state), openHome(state, 'k', { name: 'a', text: 't' }).ok, statSync(join(data, 'agy')).mode & 0o777], [true, true, 0o700]);
});

test(nameOf('A2-05'), async (t) => {
  const place = served(t, { script: OFFLINE });
  const first = await place.through({ task: { id: 'mine' } });
  const again = { task: { id: 'mine', attempt: 2 } };
  const second = await place.through(again);
  assert.deepEqual([first.code, second.code, place.said.length], ['network_error', 'network_error', 2]);
  assert.ok(place.said[0].includes('mine.1') && place.said[1].includes('mine.2'));
  // The number of the next attempt is fixed, so no attempt stays uncounted.
  assert.equal((await place.submit({ task: { id: 'mine', attempt: 9 } })).code, 'record_conflict');
  assert.deepEqual((await place.call('status', {})).tasks.map(({ task }) => task), [{ id: 'mine', attempt: 2 }]);
});

test(nameOf('A10-07'), async (t) => {
  const place = served(t, { files: FILES });
  assert.deepEqual(TOOLS.map(({ name }) => name), ['describe', 'check', 'start', 'approve', 'wait', 'status', 'result', 'cancel'], 'no operation changes a setting, a limit or the sign-in');
  const upkeep = () => everythingIn(place.base).filter((line) => !/^(?:data\/(?:state\/tasks|state\/space|state\/limits|work|agy\/tasks)|record)\b/.test(line) && !/^data(?:\/(?:state|agy))? /.test(line));
  await place.through(READ);
  const before = upkeep();
  await place.through(READ);
  assert.deepEqual(upkeep(), before, 'a task changes neither the instance file nor the sign-in');
  // Looking at the installation gives nothing over a task, and leaves the records as they are.
  const { state } = openState(situationOf(place).binding.instance, { workspaces: place.workspaces, create: false });
  const records = everythingIn(state.folder);
  assert.equal((await place.call('describe', {})).grants, 'nothing');
  await place.call('check', { request: asked(READ) });
  assert.deepEqual(everythingIn(state.folder), records);
  assert.match(COMMANDS.setup, /no setting is changed/);
});
