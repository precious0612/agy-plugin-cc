// SPDX-License-Identifier: Apache-2.0
/** @file Checks one run of agy with a stand-in: that exactly the text arrives, and only after agy has shown its rules, that nothing starts twice or as another program, that each rule stops a run in time, and that nothing of it is left. */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { askAgent, versionIn } from '../plugins/agy/scripts/lib/agent-questions.mjs';
import { writersAfter } from '../plugins/agy/scripts/lib/agent-run.mjs';
import { endOf } from '../plugins/agy/scripts/lib/job-supervisor.mjs';
import { spawnDetached } from '../plugins/agy/scripts/lib/process.mjs';
import { FIXTURES, makeTempDir } from './helpers.mjs';
import { NEEDS_LIST, OPEN, answering, leftIn, placeOf, runHere, seenBy } from './run-stage.mjs';

const SCRIPTED = (name) => ({ fixture: `1.5.25/${name}`, mode: 'B-script' });
// The recordings use tools that no task gets today. The rules for a working and a hanging tool stay the same for the ones that later tasks get.
const MORE_TOOLS = Object.freeze(['read_file', 'run_command', 'mystery_probe_tool']);
const stopOf = ({ stop }) => stop && [stop.trigger, stop.source, stop.phase];
const signalsOf = ({ stop }) => stop.signals.map(({ signal, target }) => `${signal} ${target}`);
const countsOf = (place) => { const { probes, lists, runs, texts } = seenBy(place); return [probes, lists, runs, texts]; };

test('agy gets exactly the text, once, after one question for its version and one for its rules', async (t) => {
  const texts = ['Say hello.', '  中文\r\nzweite Zeile "quoted" \'x\' \\n \u2028\n\n', '/help me', '{"event":"user"}', `x${'long '.repeat(40_000)}`];
  for (const text of texts) {
    const place = placeOf(t);
    const { report, told, folders, home } = await runHere(place, { text });
    assert.deepEqual(countsOf(place), [1, 1, 1, [text]]);
    assert.deepEqual([report.state, report.stop, report.facts.resultStatus, told], ['ran', null, 'success', ['spawned 1.6.4', 'received']]);
    const { calls } = seenBy(place);
    assert.ok(calls.every(({ argv }) => argv[0] === `--gemini_dir=${home.folder}` && argv[1] === '--no-server'), 'every start works with the folder of the conversation and without a shared server');
    const { argv, cwd } = calls.find(({ kind }) => kind === 'stream');
    assert.ok(!argv.some((argument) => argument.includes(text.slice(0, 8))), 'no part of the text is an argument');
    assert.deepEqual([cwd, argv.includes('--disable-slash-commands'), argv[argv.indexOf('--agent') + 1]], [folders.files, true, 'agy-plugin-1']);
    assert.equal(statSync(join(folders.settings, 'run.json')).mode & 0o777, 0o600);
  }
});

test('a program that was exchanged or taken away gets no text, whenever that happens', async (t) => {
  const exchanged = async (at) => {
    const place = placeOf(t);
    // In one step, because a start that is under way must find one of the two programs.
    const exchange = () => { const other = `${place.program}.other`; writeFileSync(other, `${readFileSync(place.program, 'utf8')}# another one\n`, { mode: 0o755 }); renameSync(other, place.program); };
    let asked = 0;
    const port = {
      ask: () => { asked += 1; if (asked === at) exchange(); return 'go'; },
      whenSpawned: () => { if (at === 'after the start') exchange(); return true; },
    };
    return { report: (await runHere(place, { port })).report, seen: countsOf(place) };
  };
  const refusedAt = (reached) => ({ state: 'refused', code: 'binary_changed', reached, log: null });
  assert.deepEqual(await exchanged(1), { report: refusedAt('version'), seen: [1, 0, 0, []] });
  assert.deepEqual(await exchanged(2), { report: refusedAt('rules'), seen: [1, 1, 0, []] });
  for (const at of [3, 'after the start']) {
    const { report, seen } = await exchanged(at);
    assert.deepEqual([report.facts.promptSent, report.facts.pluginStop.reason, seen], [false, 'binary_changed', [1, 1, 1, []]], String(at));
  }
  const updater = "if (argv.includes('--version')) (await import('node:fs')).rmSync(process.argv[1].replace('script.mjs', 'bin/agy'));";
  assert.deepEqual((await runHere(placeOf(t, { script: answering('', updater) }))).report, refusedAt('version'));
});

test('only a line break ends a line of agy, wherever its output is cut, and the last line needs none', async (t) => {
  // The whole output leaves in pieces of a few bytes, which also cut characters, and holds each separator that is no line break.
  const script = answering(`const events = [{ event: 'init', conversation_id: 'c', init: { cwd: process.cwd(), agent: after('--agent'), permission_mode: 'request-review' } }, { event: 'result', result: { status: 'SUCCESS', num_turns: 1, response: 'a\\u2028é😀\\u2029b\\u0085c' } }];
    const { writeSync } = await import('node:fs');
    writeSync(1, JSON.stringify(events[0]) + '\\r\\n\\n');
    await new Promise((done) => process.stdin.once('data', done));
    const rest = Buffer.from(JSON.stringify(events[1]));
    for (let at = 0; at < rest.length; at += 3) { writeSync(1, rest.subarray(at, at + 3)); await new Promise((done) => setTimeout(done, 1)); }
    process.exit(0);`);
  const { report } = await runHere(placeOf(t, { script }));
  assert.deepEqual([report.facts.response, report.facts.decodeFailures ?? 0], ['a\u2028é😀\u2029b\u0085c', 0]);
});

test('an answer counts only when agy ended by itself, in time and without an error', async (t) => {
  const answered = async (rest, limitMs) => versionIn(await askAgent(process.execPath, ['-e', `console.log('1.6.4'); ${rest}`], { launch: spawnDetached, env: {}, cwd: makeTempDir(t), limitMs }));
  assert.deepEqual([await answered('', 30_000), await answered('process.exitCode = 1;', 30_000), await answered('setInterval(() => {}, 1000);', 2500)], ['1.6.4', null, null]);
});

test('a program without a plain version, with one that is too old, or that does not start is never run', async (t) => {
  for (const [version, code] of [['1.6.4 (beta)', 'version_unknown'], ['', 'version_unknown'], ['1.6.0', 'version_too_old'], ['1.5.32', 'version_too_old']]) {
    const place = placeOf(t, { extra: { FAKE_AGY_VERSION: version } });
    assert.deepEqual([(await runHere(place)).report, countsOf(place)], [{ state: 'refused', code, reached: 'question', log: null }, [1, 0, 0, []]], version);
  }
  const without = (isMissing) => ({ ...OPEN, run: (command, args, options) => spawnDetached(isMissing(args) ? '/nothing' : command, args, options) });
  for (const [isMissing, code, reached] of [[() => true, 'version_unknown', 'question'], [(args) => !args.includes('--version'), 'agy_start_failed', 'rules']]) {
    const place = placeOf(t);
    assert.deepEqual([(await runHere(place, { port: { isolation: without(isMissing) } })).report, countsOf(place).slice(2)], [{ state: 'refused', code, reached, log: null }, [0, []]]);
  }
});

test('no text leaves unless agy itself lists exactly the rules of the run', async (t) => {
  const rules = [{ shared: { allow: ['command(git)'] } }, { project: { allow: ['read_url(example.com)'] } }, { global: { allow: ['read_file(*)'] } }, { global: { deny: ['write_file(*)', 'command(*)'] } }, { global: { deny: [] } }];
  const envelopes = [{ status: 'ERROR' }, { num_turns: 1 }, { conversation_id: 'x' }, { conversation_id: null }, { command: null }];
  for (const extra of [...rules.map((more) => ({ FAKE_AGY_RULES: JSON.stringify(more) })), ...envelopes.map((fields) => ({ FAKE_AGY_ENVELOPE: JSON.stringify(fields) }))]) {
    const place = placeOf(t, { extra });
    const { report, told } = await runHere(place);
    assert.deepEqual([report, told, countsOf(place)], [{ state: 'refused', code: 'rights_unconfirmed', reached: 'version', log: null }, [], [1, 1, 0, []]], JSON.stringify(extra));
  }
  // Rules that close more than the run asked for harm nobody.
  const stricter = placeOf(t, { extra: { FAKE_AGY_RULES: '{"shared":{"deny":["command(rm)"],"ask":["mcp(*)"]}}', FAKE_AGY_BUSINESS_ACCOUNT: '1' } });
  assert.equal((await runHere(stricter)).report.state, 'ran');
});

test('an agy that cannot list its rules, for want of a sign-in, of time or of anything else, gets no text', async (t) => {
  const cases = [["console.error('Error: authentication required'); process.exit(1);", 'auth_required'], ['process.exit(3);', 'rights_unconfirmed'], ['await new Promise(() => { setInterval(() => {}, 1000); });', 'rights_unconfirmed']];
  for (const [code, expected] of cases) {
    const place = placeOf(t, { script: answering('', `if (argv.includes('/permissions')) { ${code} }`) });
    const { report, told } = await runHere(place, { shorter: { 'startup.boundMs': 1500 } });
    assert.deepEqual([report, told], [{ state: 'refused', code: expected, reached: 'version', log: null }, []]);
  }
});

test('no text leaves when the first message names another agent, mode or folder', async (t) => {
  for (const init of [{ agent: 'other' }, { agent: null }, { permission_mode: 'always-proceed' }, { permission_mode: null }, { cwd: '/elsewhere' }]) {
    const place = placeOf(t, { extra: { FAKE_AGY_INIT: JSON.stringify(init) } });
    const { report, told } = await runHere(place);
    assert.deepEqual([report.facts.promptSent, report.facts.pluginStop.reason, endOf(report), told, countsOf(place)], [false, 'rights_unconfirmed', { outcome: 'refused', code: 'rights_unconfirmed' }, ['spawned 1.6.4'], [1, 1, 1, []]], JSON.stringify(init));
  }
});

const STEP = (name, parameters, state = 'ACTIVE') => `emit({ event: 'step_update', step_update: { step_index: 1, state: '${state}', step_type: 'tool', tool_name: ${JSON.stringify(name)}, tool_info: { name: ${JSON.stringify(name)}, parameters: ${parameters} } } });`;

test('a run is killed at its first step with another tool or outside of its folder, and nobody asks it to end first', async (t) => {
  const stubborn = "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); first(); process.stdin.resume();";
  const foreign = [['search_web', "{ query: 'x' }"], ['invoke_subagent', '{}'], ['run_command', "{ CommandLine: 'x' }"], ['read_url_content', '{}'], ['read_file', "{ Path: '/etc/hosts' }"], ['read_file', "{ Path: '../settings/run.json' }"], ['read_file', "{ Path: '~/.ssh/config' }"], [null, '{}']];
  for (const [name, parameters] of foreign) {
    const { report } = await runHere(placeOf(t, { script: answering(`${stubborn} ${STEP(name, parameters)}`) }));
    assert.deepEqual([stopOf(report).slice(0, 2), signalsOf(report), report.facts.exit.signal, endOf(report)], [['foreign_step', name ?? 'unknown'], ['SIGKILL group'], 'SIGKILL', { outcome: 'stopped', code: 'foreign_step' }], String(name));
  }
  const inside = `first(); process.stdin.resume(); ${STEP('read_file', "{ Path: process.cwd() + '/list.txt' }")} ${STEP('read_file', "{ Path: 'list.txt' }", 'DONE')} emit({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }); process.exit(0);`;
  assert.equal((await runHere(placeOf(t, { script: answering(inside) }))).report.stop, null);
});

test('a foreign step decides the end, also when agy shows it after its result or right before it ends', async (t) => {
  const result = "emit({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } });";
  for (const rest of [`${result} ${STEP('run_command', '{}', 'DONE')} setInterval(() => {}, 1000);`, `${result} ${STEP('run_command', '{}', 'DONE')} process.exit(0);`, `${STEP('run_command', '{}', 'DONE')} ${result} process.exit(0);`]) {
    const { report } = await runHere(placeOf(t, { script: answering(`first(); process.stdin.resume(); ${rest}`) }));
    assert.deepEqual([report.foreign, endOf(report)], ['run_command', { outcome: 'stopped', code: 'foreign_step' }]);
  }
});

test('agy cannot confirm a text before it got one', async (t) => {
  const early = "emit({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } });";
  const refused = await runHere(placeOf(t, { script: answering(`${early} emit({ event: 'init', init: { cwd: '/', agent: 'x', permission_mode: 'x' } }); process.stdin.resume();`) }));
  assert.deepEqual([refused.told, refused.report.facts.promptSent], [['spawned 1.6.4'], false]);
  const silent = await runHere(placeOf(t, { script: answering(`${early} first(); process.stdin.resume(); setTimeout(() => process.exit(3), 300);`) }));
  assert.deepEqual([silent.told, silent.report.facts.promptSent], [['spawned 1.6.4'], true]);
});

test('a cancel or lost records before the text end the run without it, and nothing is tried again', async (t) => {
  const codes = { cancel: { state: 'cancelled', code: 'cancelled' }, lost: { state: 'lost', code: 'records_lost' } };
  for (const answer of ['cancel', 'lost']) {
    for (const [after, probes, lists, reached] of [[1, 0, 0, 'nothing'], [2, 1, 0, 'version'], [3, 1, 1, 'rules']]) {
      const place = placeOf(t);
      let asked = 0;
      const { report, told } = await runHere(place, { port: { ask: () => { asked += 1; return asked >= after ? answer : 'go'; } } });
      assert.deepEqual([report, told, countsOf(place)], [{ ...codes[answer], reached, log: null }, [], [probes, lists, 0, []]]);
    }
  }
});

test('what happens while agy starts still holds the text back: a cancel, lost records, or a start that could not be noted', async (t) => {
  for (const [code, { answer = 'go', isNoted = true }] of Object.entries({ cancelled: { answer: 'cancel' }, records_lost: { answer: 'lost' }, not_recorded: { isNoted: false } })) {
    const place = placeOf(t);
    let isRunning = false;
    const { report, told } = await runHere(place, { port: { ask: () => (isRunning ? answer : 'go'), whenSpawned: () => { isRunning = true; return isNoted; } } });
    // Either the question before the text or the watch notices it first.
    assert.deepEqual([report.facts.promptSent, endOf(report).code, countsOf(place)[3], told], [false, code, [], ['spawned 1.6.4']]);
  }
});

test('a text that agy never reads is not called received', async (t) => {
  for (const [rest, sent] of [['first(); setTimeout(() => process.exit(3), 300);', [true, false]], ['setTimeout(() => process.exit(3), 100);', [false, false]]]) {
    for (const [index, text] of ['Say hello.', 'x'.repeat(4 << 20)].entries()) {
      const { report, told } = await runHere(placeOf(t, { script: answering(rest) }), { text });
      // Only the short text fits into the pipe, so only the long one shows already here that agy did not take it.
      assert.deepEqual([report.state, report.facts.exit.code, told, report.facts.promptSent], ['ran', 3, ['spawned 1.6.4'], sent[index]]);
    }
  }
});

test('a cancel during the run stops it by an interrupt first, and what it started ends with it', NEEDS_LIST, async (t) => {
  const place = placeOf(t, SCRIPTED('B-tool-group'));
  const { report } = await runHere(place, { tools: MORE_TOOLS, port: { ask: () => (seenBy(place).calls.some(({ kind }) => kind === 'child') ? 'cancel' : 'go') } });
  assert.deepEqual([stopOf(report).slice(0, 2), signalsOf(report)[0]], [['cancel', 'cancel'], 'SIGINT group']);
  assert.deepEqual([report.writers, await leftIn(place)], ['stopped', []], JSON.stringify([report.processes, report.facts.drain]));
  assert.ok(report.processes.some(({ origin }) => origin === 'tool'), 'the tool process was met');
});

test('the programs of a run are found also when agy takes over from the program that started it only later', NEEDS_LIST, async (t) => {
  const place = placeOf(t, { ...SCRIPTED('B-tool-group'), mayLeave: true });
  // The number stays the same and the name changes, as when a program that confines another one hands over to it.
  writeFileSync(place.program, readFileSync(place.program, 'utf8').replace('\nexec ', '\ncase "$*" in *stream-json*) sleep 1;; esac\nexec '));
  const { report } = await runHere(place, { tools: MORE_TOOLS, port: { ask: () => (seenBy(place).calls.some(({ kind }) => kind === 'child') ? 'cancel' : 'go') } });
  assert.deepEqual([report.writers, await leftIn(place)], ['stopped', []], JSON.stringify([report.processes, report.facts.drain]));
  assert.deepEqual(['agy', 'tool'].filter((origin) => !report.processes.some((one) => one.origin === origin)), []);
});

test('a run that ignores every request to end is killed', async (t) => {
  const place = placeOf(t, SCRIPTED('B-e26-unknown-open'));
  const { report } = await runHere(place, { tools: MORE_TOOLS, shorter: { quietThresholdMs: 1000, backstopMs: 2000, classCapMs: 15_000 } });
  assert.deepEqual([stopOf(report), signalsOf(report)], [['timeout', 'backstop', 'after_prompt'], ['SIGINT group', 'SIGTERM group', 'SIGKILL group']]);
  assert.equal(report.facts.exit.signal, 'SIGKILL');
  assert.ok(seenBy(place).signals.every(({ ignored }) => ignored));
});

test('a quiet run is stopped, one with a working tool is not', NEEDS_LIST, async (t) => {
  // The tool is silent for three seconds. As in a real run, the programs are listed many times before that counts as quiet.
  const busy = await runHere(placeOf(t, SCRIPTED('B-silent-tool')), { tools: MORE_TOOLS, shorter: { quietThresholdMs: 2000, 'census.otherMs': 200 } });
  assert.deepEqual([busy.report.stop, busy.report.writers], [null, 'stopped'], JSON.stringify([busy.report.stop, busy.report.processes, busy.report.facts.marks]));
  for (const name of ['B-dead-command', 'B-daemon', 'B-mcp-early']) {
    const place = placeOf(t, SCRIPTED(name));
    const { report } = await runHere(place, { tools: MORE_TOOLS, shorter: { quietThresholdMs: 1500 } });
    assert.deepEqual([stopOf(report).slice(0, 2), report.writers, await leftIn(place)], [['stalled', 'quiet'], 'stopped', []], name);
    if (name === 'B-mcp-early') assert.ok(report.processes.filter(({ origin }) => origin === 'early').length >= 2);
  }
});

test('a quiet run without any tool is stopped, and the conversation is still named', async (t) => {
  const { report } = await runHere(placeOf(t, SCRIPTED('B-e25-quiet')), { shorter: { quietThresholdMs: 1200 } });
  assert.deepEqual([stopOf(report), report.facts.conversationId], [['stalled', 'quiet', 'after_prompt'], '00000000-0000-4000-8000-000000000001']);
});

const STARTUP = { 'startup.boundMs': 1200, 'startup.helperGraceMs': 500, 'startup.startupGraceMs': 500, 'startup.pipeDrainMs': 400 };

test('a run that never gets going is stopped at its start limit, agy itself first and then its group', async (t) => {
  for (const [name, isSent] of [['B-startup-before-init', false], ['B-startup-after-init', true], ['B-startup-after-prompt', true]]) {
    const { report } = await runHere(placeOf(t, SCRIPTED(name)), { shorter: STARTUP });
    assert.deepEqual([stopOf(report).slice(0, 2), signalsOf(report)[0]], [['startup', 'startup_bound'], 'SIGINT leader'], name);
    assert.equal(report.facts.promptSent, isSent, `${name}: without a first message there is no text`);
    const after = Date.parse(report.stop.at) - Date.parse(report.facts.marks.spawn);
    assert.ok(after >= 1200 && after < 3000, `${name} after ${after} ms`);
  }
  const { report } = await runHere(placeOf(t, SCRIPTED('B-startup-stubborn')), { shorter: STARTUP });
  assert.deepEqual([signalsOf(report), report.facts.exit.signal], [['SIGINT leader', 'SIGINT group', 'SIGKILL group'], 'SIGKILL']);
});

test('a question to sign in stops the run before the start limit', async (t) => {
  const { report } = await runHere(placeOf(t, SCRIPTED('B-startup-sign-in')), { shorter: { ...STARTUP, 'startup.boundMs': 20_000 } });
  assert.deepEqual(stopOf(report).slice(0, 2), ['startup', 'sign_in_prompt']);
});

test('a helper in the group of agy may end by itself, and one that stays is ended', NEEDS_LIST, async (t) => {
  const brief = await runHere(placeOf(t, SCRIPTED('B-helper-brief')), { tools: MORE_TOOLS, shorter: { containmentWaitMs: 4000 } });
  assert.deepEqual([brief.report.facts.drain.end, brief.report.facts.drain.signals, brief.report.writers], ['natural', [], 'stopped']);
  const place = placeOf(t, SCRIPTED('B-helper-stays'));
  const stays = await runHere(place, { tools: MORE_TOOLS, shorter: { containmentWaitMs: 1000 } });
  assert.ok(stays.report.facts.drain.signals.some(({ signal, sent }) => signal === 'SIGTERM' && sent));
  assert.deepEqual([stays.report.writers, await leftIn(place)], ['stopped', []]);
});

test('a run whose working folder or records vanish is stopped', async (t) => {
  const place = placeOf(t, SCRIPTED('B-e25-quiet'));
  const isRunning = () => seenBy(place).calls.some(({ kind }) => kind === 'stream');
  const { report } = await runHere(place, { port: { ask: () => { if (isRunning()) rmSync(join(place.folder, 'files'), { recursive: true, force: true }); return 'go'; } } });
  assert.deepEqual(stopOf(report).slice(0, 2), ['workspace_removed', 'workspace']);
  const other = placeOf(t, SCRIPTED('B-e25-quiet'));
  const lost = await runHere(other, { port: { ask: () => (seenBy(other).calls.some(({ kind }) => kind === 'stream') ? 'lost' : 'go') } });
  assert.deepEqual(stopOf(lost.report).slice(0, 2), ['root_vanished', 'root']);
});

test('a run that floods its output is stopped, and only a fixed amount of it is kept', async (t) => {
  // It never ends a line, so nothing that reads lines would ever stop it.
  const place = placeOf(t, { script: answering("const piece = 'x'.repeat(1 << 20); const go = () => { while (process.stdout.write(piece)); process.stdout.once('drain', go); }; go(); process.stdout.on('error', () => {}); setInterval(() => {}, 1000);") });
  const [before, begun] = [process.memoryUsage().rss, Date.now()];
  const { report } = await runHere(place);
  assert.deepEqual(stopOf(report).slice(0, 2), ['output_limit', 'stdout']);
  assert.ok(process.memoryUsage().rss - before < 700 * 1024 * 1024);
  assert.ok(Date.now() - begun < 30_000, 'the flood itself stops the run, not a later limit');
});

test('a run that gave its result but does not end is stopped after it', async (t) => {
  const { stream } = JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'R-response-only-sp07.json'), 'utf8'));
  const script = join(makeTempDir(t), 'script.json');
  writeFileSync(script, JSON.stringify({ stream, script: [{ emit: 0 }, { stdin: true }, { emit: [1, stream.length] }, { hang: {} }] }));
  const { report } = await runHere(placeOf(t, { mode: 'B-script', extra: { FAKE_AGY_SCRIPT: script } }), { shorter: { resultToExitMs: 600 } });
  assert.deepEqual([stopOf(report), endOf(report)], [['result_wait', 'result_wait', 'after_result'], { outcome: 'completed', code: 'ok' }]);
});

test('what agy says about its start, its quota and its log reaches the report', async (t) => {
  const runWith = async (stderr) => {
    const path = join(makeTempDir(t), 'scenario.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'R-response-only-sp07.json'), 'utf8')), stderr, exit: 1 }));
    return (await runHere(placeOf(t, { mode: 'F-log-writer', extra: { FAKE_AGY_SCENARIO: path } }))).report;
  };
  const signedOut = await runWith('Error: authentication required\n');
  assert.equal(signedOut.startup.matches[0].failureClass, 'auth_required');
  assert.ok(signedOut.log !== null && Object.values(signedOut.facts.marks).every((mark) => Number.isFinite(Date.parse(mark))));
  const exhausted = await runWith('AGY_ERROR {"status":"RESOURCE_EXHAUSTED","code":429,"retryable":false,"message":"quota exceeded"}\n');
  assert.deepEqual([signedOut.billing.failureClass, exhausted.billing.failureClass], ['auth_required', 'quota_exhausted']);
  const silent = (await runHere(placeOf(t))).report;
  assert.deepEqual([silent.log, silent.startup.matches, silent.billing.failureClass], [null, [], null]);
});

test('the log of agy is handed over masked, and the raw one is gone, also when the run was refused or held back', async (t) => {
  for (const [extra, port] of [[{}, {}], [{ FAKE_AGY_RULES: '{"shared":{"allow":["command(*)"]}}' }, {}], [{}, { whenSpawned: () => false }]]) {
    const place = placeOf(t, { mode: 'F-log-writer', extra });
    const { folders, report } = await runHere(place, { port });
    assert.deepEqual([readdirSync(place.folder).sort(), readdirSync(folders.out)], [['check', 'files', 'out', 'settings'], ['tmp']]);
    assert.ok(report.log.includes('signed in') && !report.log.includes('fixture.person') && !report.log.includes(place.home), report.log);
  }
});

test('programs are called stopped only when each list could be read, agy stood in one, and none is left', async (t) => {
  const fine = { groupAliveAtEnd: false, survivors: [], wasListed: true, failures: [] };
  assert.equal(writersAfter(fine), 'stopped');
  assert.equal(writersAfter({ ...fine, failures: [{ check: 'signal' }] }), 'stopped', 'a signal that found nobody any more');
  for (const change of [{ groupAliveAtEnd: true }, { groupAliveAtEnd: null }, { survivors: [{}] }, { wasListed: false }, { failures: [{ check: 'signal' }, { check: 'census' }] }]) assert.equal(writersAfter({ ...fine, ...change }), 'unproven', JSON.stringify(change));
  // A host that gives no list proves nothing, whatever the run looked like.
  const { report } = await runHere(placeOf(t));
  assert.deepEqual([report.writers, report.facts.drain.areProven], NEEDS_LIST.skip ? ['unproven', false] : ['stopped', true], JSON.stringify(report.facts.drain));
});
