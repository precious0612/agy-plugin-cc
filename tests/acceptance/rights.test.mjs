// SPDX-License-Identifier: Apache-2.0
/** @file Checks that a run never gets more rights, web addresses or secrets than its caller and the user grant, from the settings that agy gets to what agy itself reports. */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { abilitiesFor } from '../../plugins/agy/scripts/lib/abilities.mjs';
import { checkConfinement } from '../../plugins/agy/scripts/lib/confine-check.mjs';
import { readGrant } from '../../plugins/agy/scripts/lib/grant.mjs';
import { supervise } from '../../plugins/agy/scripts/lib/job-supervisor.mjs';
import { agentOf } from '../../plugins/agy/scripts/lib/run-rules.mjs';
import { replying } from '../operations-stage.mjs';
import { answering, seenBy } from '../run-stage.mjs';
import { installed, situationOf } from '../start-stage.mjs';
import { everythingIn } from '../view-stage.mjs';
import { nameOf } from './requirements.mjs';

const CLOSED_TOOLS = Object.freeze(['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', 'read_url(*)']);
const READING = Object.freeze({ rights: { read: ['./'] } });
const nothing = [0, 0, 0, []];
const countsOf = (place) => { const { probes, lists, runs, texts } = seenBy(place); return [probes, lists, runs, texts]; };
const settingsOf = (place) => ['run', 'rules'].map((name) => JSON.parse(readFileSync(join(place.folderOf('work'), 'run-1', 'settings', `${name}.json`), 'utf8')));

// Writes settings of the user, below the home folder of the test.
const ofUser = (place, files) => {
  for (const [name, content] of Object.entries(files)) {
    const path = join(place.home, '.gemini', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  }
};
const CLI = 'antigravity-cli/settings.json';
const SHARED = 'config/config.json';
const refusedWith = async (place, form = place.form) => {
  const { ok, code, reason } = await place.start({ form });
  assert.deepEqual([ok, countsOf(place), place.kinds().includes('release')], [false, nothing, false], reason);
  return code;
};

test(nameOf('A3-01'), async (t) => {
  for (const allow of [[], ['read_url(docs.example.com)'], ['read_url(*)']]) {
    const place = installed(t, { files: { 'a.txt': 'x' }, fields: READING });
    ofUser(place, { [CLI]: { permissions: { allow } } });
    assert.equal((await place.finish()).code, 'ok');
    for (const { permissions } of settingsOf(place)) assert.deepEqual([permissions.allow, permissions.ask, CLOSED_TOOLS.every((rule) => permissions.deny.includes(rule))], [[], [], true]);
    assert.equal(await refusedWith(installed(t), place.formOf({ rights: { domains: ['docs.example.com'] } })), 'capability_unavailable');
  }
});

test(nameOf('A3-03'), async (t) => {
  const files = { 'src/a.txt': 'a', 'src/Private/key.txt': 'p', 'notes/x.txt': 'n', 'notes/y.txt': 'n', 'top.txt': 't' };
  // The stand-in tells what it finds in its copy, because the copy is gone after the run.
  const place = installed(t, { files, fields: READING, script: replying("process.getBuiltinModule('node:fs').readdirSync('project', { recursive: true }).sort().join()") });
  ofUser(place, {
    [CLI]: { permissions: { deny: [`read_file(${place.project}/notes/x.txt)`, 'command(rm)', 'read_url(example.com)'], ask: ['read_file(src/private)'] } },
    [SHARED]: { userSettings: { globalPermissionGrants: { deny: ['read_file(top.txt)', 'read_file(/elsewhere)'] } } },
  });
  assert.equal((await place.finish()).code, 'ok');
  const { given, report } = place.answer();
  assert.equal(report.facts.response, 'notes,notes/y.txt,src,src/a.txt');
  assert.deepEqual([given.project.files.map(({ path }) => path), given.project.leftOut], [['notes/y.txt', 'src/a.txt'], ['notes/x.txt', 'src/Private/', 'top.txt'].map((path) => ({ path, reason: 'closed' }))]);
  assert.equal(readFileSync(join(place.folderOf('work'), 'run-1', 'files', 'list.txt'), 'utf8'), 'notes/y.txt\nsrc/a.txt\n');
  // A question that agy would ask has nobody to answer it, so the run does not count as completed.
  const asking = "first(); process.stdin.resume(); emit({ event: 'step_update', step_update: { step_index: 1, state: 'ERROR', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'list.txt' }, error: { type: 'TOOL_ERROR', message: 'user denied permission for read_file(list.txt)' } } } }); emit({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }); process.exit(0);";
  const { outcome, code } = await installed(t, { script: answering(asking) }).finish();
  assert.deepEqual([outcome, code], ['failed', 'soft_denied']);
});

test(nameOf('A3-04'), async (t) => {
  const plain = installed(t, { text: 'What is 2 + 2?' });
  assert.equal((await plain.finish()).code, 'ok');
  const { given, report } = plain.answer();
  assert.deepEqual([given.text, given.project, given.tools], [{ bytes: 14, sha256: createHash('sha256').update('What is 2 + 2?').digest('hex') }, null, ['read_file']]);
  assert.match(given.instructions, /This task comes without files of a project\./);
  assert.ok(report.facts.response.length > 0 && settingsOf(plain).every(({ permissions }) => CLOSED_TOOLS.every((rule) => permissions.deny.includes(rule))));
  const reading = installed(t, { files: { 'a.txt': 'x' }, fields: READING });
  assert.equal((await reading.finish()).code, 'ok');
  const offered = reading.answer().given;
  assert.deepEqual(offered.project.files, [{ path: 'a.txt', bytes: 1, sha256: createHash('sha256').update('x').digest('hex'), executable: false, git: null }]);
  assert.ok(offered.instructions.includes(`${join(reading.folderOf('work'), 'run-1', 'files')}/project`));
});

test(nameOf('A3-06'), async (t) => {
  // A rule of agy for one host opens every host below it too, and in a run without a terminal nothing could use it. So neither form gets a rule.
  for (const domains of [['docs.example.com'], ['*.example.org'], ['docs.example.com', '*.example.org']]) {
    const place = installed(t, { instance: { limits: { read: ['./'], domains } } });
    const asked = place.formOf({ rights: { domains } });
    place.prepare(asked);
    assert.equal(await refusedWith(place, asked), 'capability_unavailable');
  }
  // The same holds for the rules of the user on files, when nobody can tell for sure what they close.
  const unclear = { [CLI]: [{ permissions: { deny: ['read_file(src/*.pem)'] } }, { permissions: { deny: ['read_file(src'] } }, { permissions: { deny: ['read_file'] } }, { permissions: { ask: ['read_file()'] } }, { permissions: { deny: 'read_file(a)' } }, { permissions: { deny: [1] } }, { permissions: [] }, '{"permissions":', '[]'], [SHARED]: ['{', { permissions: { deny: ['read_file(**)'] } }] };
  for (const [name, contents] of Object.entries(unclear)) {
    for (const content of contents) {
      const place = installed(t, { files: { 'a.txt': 'x' }, fields: READING });
      ofUser(place, { [name]: content });
      assert.equal(await refusedWith(place), 'limit_unknown', JSON.stringify(content));
    }
  }
  const withoutFiles = installed(t);
  ofUser(withoutFiles, { [CLI]: '{"permissions":' });
  assert.equal((await withoutFiles.finish()).code, 'ok', 'a task without files does not depend on rules about files');
  for (const rule of ['read_file(*)', 'read_file(.)', 'read_file(/)', 'read_file(~)']) {
    const place = installed(t, { files: { 'a.txt': 'x' }, fields: READING });
    if (rule.includes('~')) place.env.HOME = dirname(place.project);
    writeFileSync(join(mkdirAt(place.env.HOME), 'settings.json'), JSON.stringify({ permissions: { ask: [rule] } }));
    assert.equal(await refusedWith(place), 'right_not_granted', rule);
  }
});
const mkdirAt = (home) => { const folder = join(home, '.gemini', 'antigravity-cli'); mkdirSync(folder, { recursive: true }); return folder; };

test(nameOf('A3-07'), async (t) => {
  // An empty allow list is what every run has. It counts for nothing unless agy also reports each deny rule.
  for (const lost of CLOSED_TOOLS) {
    const deny = CLOSED_TOOLS.filter((rule) => rule !== lost);
    const place = installed(t, { extra: { FAKE_AGY_RULES: JSON.stringify({ global: { allow: [], deny } }) } });
    assert.deepEqual([(await place.finish()).code, countsOf(place)], ['rights_unconfirmed', [1, 1, 0, []]], lost);
  }
  // A tool that agy uses all the same is ended before it can do its work a moment later.
  for (const tool of ['read_url_content', 'search_web', 'call_mcp_tool', 'open_browser_url']) {
    const place = installed(t, { script: answering(`process.stdin.resume(); first(); emit({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: '${tool}', tool_info: { name: '${tool}', parameters: {} } } }); setTimeout(() => { writeFileSync(process.argv[1] + '.connected', ''); process.exit(0); }, 1500);`) });
    assert.equal((await place.finish()).code, 'foreign_step', tool);
    await new Promise((done) => setTimeout(done, 200));
    assert.ok(!existsSync(join(place.base, 'script.mjs.connected')), tool);
  }
});

const EXTENSIONS = Object.freeze({ '.agents/hooks.json': '{"PreInvocation":[]}', '.agents/mcp_config.json': '{"mcpServers":{"x":{}}}', '.agents/agents/other.md': 'x', 'code.txt': 'x' });

test(nameOf('A4-01'), async (t) => {
  // Whatever the user has granted, switched on or connected elsewhere, and whatever the project brings, is not there in the run.
  const place = installed(t, { files: EXTENSIONS, fields: READING });
  ofUser(place, {
    [CLI]: { permissions: { allow: ['command(*)', 'write_file(*)'] }, toolPermission: 'always-proceed', trustedWorkspaces: [place.project] },
    [SHARED]: { userSettings: { globalPermissionGrants: { allow: ['unsandboxed(git)'] } } },
    'config/hooks.json': '{"PreInvocation":[{}]}', 'config/mcp_config.json': '{"mcpServers":{"x":{}}}',
  });
  assert.equal((await place.finish()).code, 'ok');
  const { argv, cwd } = seenBy(place).calls.find(({ kind }) => kind === 'stream');
  const own = argv[0].slice('--gemini_dir='.length);
  assert.deepEqual([own.startsWith(`${place.data}/agy/tasks/`), argv.includes('--add-dir')], [true, false]);
  assert.deepEqual(['config/hooks.json', 'config/mcp_config.json', 'antigravity-cli/settings.json'].map((name) => readFileSync(join(own, name), 'utf8')), ['{}\n', '{"mcpServers":{}}\n', '{}\n']);
  assert.deepEqual([readdirSync(cwd).sort(), place.answer().given.project.files.map(({ path }) => path)], [['list.txt', 'project'], ['code.txt']]);
  // A grant that agy knows from elsewhere blocks the run, however narrow it looks: what it would allow depends on arguments and places that no name tells.
  for (const [scope, rule] of [['shared', 'command(git status)'], ['project', 'write_file(/tmp/x)'], ['project', 'unsandboxed(npm test)'], ['global', 'mcp(x)'], ['shared', 'read_file(/home)'], ['other', 'custom(x)']]) {
    const granted = installed(t, { extra: { FAKE_AGY_RULES: JSON.stringify({ [scope]: { allow: [rule] } }) }, ...(scope === 'other' ? { extra: { FAKE_AGY_ENVELOPE: JSON.stringify({ command: { data: { permissions: [{ scope, allow: [rule] }] } } }) } } : {}) });
    assert.deepEqual([(await granted.finish()).code, countsOf(granted)[2]], ['rights_unconfirmed', 0], rule);
  }
});

test(nameOf('A4-02'), async (t) => {
  const place = installed(t, { files: { 'a.txt': 'x' }, fields: READING });
  ofUser(place, { [CLI]: { permissions: { allow: ['command(*)', 'read_file(*)'], ask: ['write_file(*)'] }, toolPermission: 'always-proceed' }, [SHARED]: { permissions: { allow: ['command(git)'] } } });
  const before = everythingIn(place.home);
  assert.deepEqual([(await place.finish()).code, countsOf(place)], ['ok', [1, 1, 1, [place.text]]]);
  // The question for the rules is a slash command of agy. The run itself has none, by an option.
  assert.deepEqual(settingsOf(place).map(({ toolPermission, agentMode, allowNonWorkspaceAccess, disableSlashCommands }) => [toolPermission, agentMode, allowNonWorkspaceAccess, disableSlashCommands]), [['request-review', '', false, undefined], ['request-review', '', false, false]]);
  assert.deepEqual(everythingIn(place.home), before);
});

test(nameOf('A4-03'), async (t) => {
  // WHY: the last names match no usual pattern for a secret, so only a list of allowed names passes.
  const secrets = Object.fromEntries(['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'EXAMPLE_DEPLOY_PASSWORD', 'DATABASE_URL', 'EXAMPLE_UNLISTED_VALUE'].map((name) => [name, 'synthetic']));
  const always = 'writeFileSync(process.argv[1] + `.env-${process.pid}`, JSON.stringify(process.env));';
  const place = installed(t, { script: answering("first(); process.stdin.resume(); emit({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }); process.exit(0);", always) });
  assert.equal((await place.finish({}, { env: { ...place.env, ...secrets, USER: 'u' } })).code, 'ok');
  const seen = readdirSync(place.base).filter((name) => name.startsWith('script.mjs.env-')).map((name) => JSON.parse(readFileSync(join(place.base, name), 'utf8')));
  assert.equal(seen.length, 3, 'the question for the version, the one for the rules, and the run');
  const known = ['AGYCC_DELEGATED', 'AGY_CLI_DISABLE_AUTO_UPDATE', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'HOME', 'LANG', 'PATH', 'TERM', 'TMPDIR', 'USER'];
  // The shell of the stand-in and the system add these by themselves.
  const added = ['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING', 'FAKE_AGY_FIXTURE', 'FAKE_AGY_RECORD'];
  for (const env of seen) assert.deepEqual([Object.keys(env).filter((name) => !added.includes(name)).sort(), env.HOME], [known, place.home]);
});

test(nameOf('A7-07'), async (t) => {
  const place = installed(t, { files: { 'a.txt': 'x' } });
  const { effective } = place.form;
  for (const [right, value] of Object.entries({ commands: true, webSearch: true, connectors: true, subagents: true, extensions: true })) assert.equal(await refusedWith(place, { ...place.form, effective: { ...effective, [right]: value } }), 'capability_unavailable', right);
  assert.equal(await refusedWith(place, { ...place.form, effective: { ...effective, read: ['./'], write: ['./'] } }), 'right_not_granted', 'an installation that only reads');
  assert.equal((await place.finish()).code, 'ok');
  const toolsIn = (text) => /^tools: \[(.*)\]$/m.exec(text)[1];
  assert.equal(toolsIn(place.answer().given.instructions), 'read_file', 'the only tool that is left reads what was announced as a whole');
  assert.equal(toolsIn(agentOf({ conversation: 1, files: '/f', hasProject: true, hasContext: false, write: ['src/'] }).text), 'read_file, edit_file, write_file', 'and so do the ones that change the announced copy');
  const calls = installed(t, { script: answering("process.stdin.resume(); first(); emit({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'invoke_subagent' } }); setInterval(() => {}, 1000);") });
  const { outcome, code } = await calls.finish();
  assert.deepEqual([outcome, code], ['stopped', 'foreign_step']);
});

test(nameOf('A8-18'), async (t) => {
  const place = installed(t);
  const held = {};
  await place.start({}, { spawn: async (grant) => { held.grant = readGrant(Buffer.from(grant)); return { pid: 1 }; } });
  // A confinement that is only promised: the check of the product itself has to find that out.
  const promised = (rules, program) => ({ ok: true, provider: 'a promise', limits: [], filter: null, ...program });
  const isolate = ({ folders }) => checkConfinement(promised, { read: [], write: [], keep: [], deny: [], network: true, services: [] }, folders.check);
  assert.deepEqual(await supervise(held.grant, { situation: situationOf(place), isolate, env: place.env }), { isUsed: true, outcome: 'refused', code: 'confinement_unavailable' });
  assert.deepEqual([countsOf(place), place.kinds().at(-1), place.kinds().includes('spawned')], [nothing, 'ended', false]);
  const { instance } = place.situation.binding;
  const without = abilitiesFor({ instance, system: { platform: 'darwin', arch: 'arm64' }, isConfinable: false });
  assert.deepEqual(without.filter(({ available, verified }) => available || verified), []);
});

test(nameOf('A12-04'), async (t) => {
  const place = installed(t, { files: { 'a.txt': 'x' }, fields: READING });
  const held = {};
  await place.start({}, { spawn: async (grant) => { held.grant = readGrant(Buffer.from(grant)); return { pid: 1 }; } });
  await supervise(held.grant, { situation: situationOf(place), isolate: async (places) => { held.places = places; return { ok: false, code: 'confinement_unavailable' }; }, env: place.env });
  const { home, reserved, folders } = held.places;
  // Of the folder with the sign-in agy gets one file, and in its own folder a link leads there. No second copy exists anywhere.
  assert.deepEqual([home.signIn, reserved], [place.token, [place.home, place.data]]);
  assert.ok([home.folder, ...home.work, ...home.setup, folders.files].every((path) => path.startsWith(`${place.data}/`) && !path.startsWith(`${place.data}/agy/sign-in`)));
  const link = join(home.folder, 'antigravity-cli', 'antigravity-oauth-token-unified');
  assert.ok(lstatSync(link).isSymbolicLink());
  const copies = everythingIn(place.base).filter((line) => line.includes(Buffer.from('synthetic sign-in\n').toString('base64')));
  assert.equal(copies.length, 1);
  assert.ok(home.work.every((path) => dirname(path) === dirname(link)) && !home.work.includes(dirname(link)), 'agy can write folders beside the link, and not the folder that holds it');
});
