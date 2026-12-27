// SPDX-License-Identifier: Apache-2.0
/** @file Checks one run of agy with a stand-in: that exactly the text arrives, that nothing starts twice or as another program, that each rule stops a run in time, and that nothing of it is left. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { endOf } from '../plugins/agy/scripts/lib/job-supervisor.mjs';
import { spawnDetached } from '../plugins/agy/scripts/lib/process.mjs';
import { FIXTURES, makeTempDir } from './helpers.mjs';
import { leftIn, placeOf, runHere, seenBy, standIn } from './run-stage.mjs';

// WHY: some hosts give no list of all programs, and then nobody can tell which ones a run started. The checks of the project run where there is one.
const NEEDS_LIST = { skip: process.env.CI === undefined && spawnSync('ps', ['-A']).status !== 0 && 'this host gives no list of programs' };

const SCRIPTED = (name) => ({ fixture: `1.5.25/${name}`, mode: 'B-script' });
const stopOf = ({ stop }) => stop && [stop.trigger, stop.source, stop.phase];
const signalsOf = ({ stop }) => stop.signals.map(({ signal, target }) => `${signal} ${target}`);

test('agy gets exactly the text, once, after one question for its version, and its private settings stay in the folder of the run', async (t) => {
  const texts = ['Say hello.', '  中文\r\nzweite Zeile "quoted" \'x\' \\n \u2028\n\n', '/help me', '{"event":"user"}', `x${'long '.repeat(40_000)}`];
  for (const text of texts) {
    const place = placeOf(t);
    const { report, told } = await runHere(place, { text });
    const seen = seenBy(place);
    assert.deepEqual([seen.probes, seen.runs, seen.texts], [1, 1, [text]]);
    assert.deepEqual([report.state, report.stop, report.facts.resultStatus, told], ['ran', null, 'success', ['spawned 1.5.25', 'received']]);
    const [{ argv, cwd }] = seen.calls.filter(({ kind }) => kind === 'stream');
    assert.ok(!argv.some((argument) => argument.includes(text.slice(0, 8))), 'no part of the text is an argument');
    assert.ok(cwd.endsWith('/run/files') && argv.includes('--disable-slash-commands'));
    assert.equal(statSync(join(place.folder, 'settings.json')).mode & 0o777, 0o600);
  }
});

test('a program that was exchanged gets no text, whenever that happens', async (t) => {
  const exchanged = async (at) => {
    const place = placeOf(t);
    const path = join(place.base, 'agy.mjs');
    writeFileSync(path, `import ${JSON.stringify(standIn().path)};\n`);
    const program = standIn(path);
    const exchange = () => { rmSync(path); writeFileSync(path, `import ${JSON.stringify(standIn().path)}; // another one\n`); };
    let asked = 0;
    if (at === 'before') exchange();
    const { report } = await runHere(place, { program, port: {
      ask: () => { asked += 1; if (at === 'after the version' && asked === 2) exchange(); return 'go'; },
      whenSpawned: () => { if (at === 'after the start') exchange(); return true; },
    } });
    return { report, seen: seenBy(place) };
  };
  const [before, between, late] = [await exchanged('before'), await exchanged('after the version'), await exchanged('after the start')];
  assert.deepEqual([before.report, before.seen.probes, before.seen.runs], [{ state: 'refused', code: 'binary_changed' }, 0, 0]);
  assert.deepEqual([between.report, between.seen.probes, between.seen.runs], [{ state: 'refused', code: 'binary_changed' }, 1, 0]);
  assert.deepEqual([late.report.facts.promptSent, late.report.facts.pluginStop.reason, late.seen.texts], [false, 'binary_changed', []]);
});

test('a program without a plain version, or one that does not answer, is never run', async (t) => {
  for (const extra of [{ FAKE_AGY_VERSION: '1.6.4 (beta)' }, { FAKE_AGY_VERSION: '' }]) {
    const place = placeOf(t, { extra });
    assert.deepEqual([(await runHere(place)).report, seenBy(place).runs], [{ state: 'refused', code: 'version_unknown' }, 0]);
  }
  const place = placeOf(t);
  const missing = { ...standIn(), command: join(place.base, 'nothing') };
  assert.deepEqual((await runHere(place, { program: missing })).report, { state: 'refused', code: 'version_unknown' });
  const failing = placeOf(t);
  const launch = (command, args, options) => spawnDetached(args.includes('--version') ? command : join(failing.base, 'nothing'), args, options);
  assert.deepEqual((await runHere(failing, { port: { launch } })).report, { state: 'refused', code: 'start_failed' });
});

test('a cancel or lost records before the text end the run without it, and nothing is tried again', async (t) => {
  const codes = { cancel: { state: 'cancelled', code: 'cancelled' }, lost: { state: 'lost', code: 'records_lost' } };
  for (const answer of ['cancel', 'lost']) {
    for (const [after, probes] of [[1, 0], [2, 1]]) {
      const place = placeOf(t);
      let asked = 0;
      const { report, told } = await runHere(place, { port: { ask: () => { asked += 1; return asked >= after ? answer : 'go'; } } });
      const seen = seenBy(place);
      assert.deepEqual([report, told, seen.probes, seen.runs], [codes[answer], [], probes, 0]);
    }
  }
});

test('what happens while agy starts still holds the text back: a cancel, lost records, or a start that could not be noted', async (t) => {
  const cases = {
    cancelled: [{ answer: 'cancel' }, { outcome: 'cancelled', code: 'cancelled' }],
    records_lost: [{ answer: 'lost' }, { outcome: 'refused', code: 'records_lost' }],
    not_recorded: [{ isNoted: false }, { outcome: 'refused', code: 'not_recorded' }],
  };
  for (const [reason, [{ answer = 'go', isNoted = true }, end]] of Object.entries(cases)) {
    const place = placeOf(t);
    let isRunning = false;
    // The watch asks as well, so only the first answer after the start may come from the question before the text.
    let asked = 0;
    const ask = () => { asked += isRunning ? 1 : 0; return asked === 1 ? answer : 'go'; };
    const { report, told } = await runHere(place, { port: { ask, whenSpawned: () => { isRunning = true; return isNoted; } } });
    assert.deepEqual([report.facts.promptSent, report.facts.pluginStop.reason, report.stop, endOf(report)], [false, reason, null, end]);
    assert.deepEqual([seenBy(place).texts, told], [[], ['spawned 1.5.25']], reason);
  }
});

test('a text that agy never reads is not called received', async (t) => {
  const place = placeOf(t);
  const path = join(place.base, 'agy.mjs');
  writeFileSync(path, "if (process.argv.includes('--version')) console.log('1.6.4'); else setTimeout(() => process.exit(3), 100);\n");
  for (const [index, text] of ['Say hello.', 'x'.repeat(4 << 20)].entries()) {
    const folder = join(place.base, `run-${index}`);
    mkdirSync(folder);
    const { report, told } = await runHere({ ...place, folder }, { program: standIn(path), text });
    assert.deepEqual([report.state, report.facts.exit.code, told], ['ran', 3, ['spawned 1.6.4']]);
    // Only the short text fits into the pipe, so only the long one shows already here that agy did not take it.
    assert.equal(report.facts.promptSent, index === 0);
  }
});

test('a cancel during the run stops it by an interrupt first, and what it started ends with it', NEEDS_LIST, async (t) => {
  const place = placeOf(t, SCRIPTED('B-tool-group'));
  const { report } = await runHere(place, { port: { ask: () => (seenBy(place).calls.some(({ kind }) => kind === 'child') ? 'cancel' : 'go') } });
  assert.deepEqual([stopOf(report).slice(0, 2), signalsOf(report)[0]], [['cancel', 'cancel'], 'SIGINT group']);
  assert.deepEqual([report.writers, await leftIn(place)], ['stopped', []]);
  assert.ok(report.processes.some(({ origin }) => origin === 'tool'), 'the tool process was met');
});

test('a run that ignores every request to end is killed', async (t) => {
  const place = placeOf(t, SCRIPTED('B-e26-unknown-open'));
  const { report } = await runHere(place, { shorter: { quietThresholdMs: 1000, backstopMs: 2000, classCapMs: 15_000 } });
  assert.deepEqual([stopOf(report), signalsOf(report)], [['timeout', 'backstop', 'after_prompt'], ['SIGINT group', 'SIGTERM group', 'SIGKILL group']]);
  assert.equal(report.facts.exit.signal, 'SIGKILL');
  assert.ok(seenBy(place).signals.every(({ ignored }) => ignored));
});

test('a quiet run is stopped, one with a working tool is not', NEEDS_LIST, async (t) => {
  const busy = await runHere(placeOf(t, SCRIPTED('B-silent-tool')), { shorter: { quietThresholdMs: 1200 } });
  assert.deepEqual([busy.report.stop, busy.report.writers], [null, 'stopped']);
  for (const name of ['B-dead-command', 'B-daemon', 'B-mcp-early']) {
    const place = placeOf(t, SCRIPTED(name));
    const { report } = await runHere(place, { shorter: { quietThresholdMs: 1500 } });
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
  for (const name of ['B-startup-before-init', 'B-startup-after-init', 'B-startup-after-prompt']) {
    const { report } = await runHere(placeOf(t, SCRIPTED(name)), { shorter: STARTUP });
    assert.deepEqual([stopOf(report).slice(0, 2), signalsOf(report)[0]], [['startup', 'startup_bound'], 'SIGINT leader'], name);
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
  const brief = await runHere(placeOf(t, SCRIPTED('B-helper-brief')), { shorter: { containmentWaitMs: 4000 } });
  assert.deepEqual([brief.report.facts.drain.end, brief.report.facts.drain.signals, brief.report.writers], ['natural', [], 'stopped']);
  const place = placeOf(t, SCRIPTED('B-helper-stays'));
  const stays = await runHere(place, { shorter: { containmentWaitMs: 1000 } });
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
  const place = placeOf(t);
  const path = join(place.base, 'agy.mjs');
  // It never ends a line, so nothing that reads lines would ever stop it.
  writeFileSync(path, `if (process.argv.includes('--version')) console.log('1.6.4');
else { const piece = 'x'.repeat(1 << 20); const go = () => { while (process.stdout.write(piece)); process.stdout.once('drain', go); }; go(); process.stdout.on('error', () => {}); setInterval(() => {}, 1000); }\n`);
  const [before, begun] = [process.memoryUsage().rss, Date.now()];
  const { report } = await runHere(place, { program: standIn(path) });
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
    const place = placeOf(t, { mode: 'F-log-writer' });
    const scenario = { ...JSON.parse(readFileSync(join(FIXTURES, '1.5.20', 'R-response-only-sp07.json'), 'utf8')), stderr, exit: 1 };
    const path = join(place.base, 'scenario.json');
    writeFileSync(path, JSON.stringify(scenario));
    return (await runHere({ ...place, env: { ...place.env, FAKE_AGY_SCENARIO: path } })).report;
  };
  const signedOut = await runWith('Error: authentication required\n');
  assert.equal(signedOut.startup.matches[0].failureClass, 'auth_required');
  assert.ok(signedOut.facts.logFacts !== null && Object.values(signedOut.facts.marks).every((mark) => Number.isFinite(Date.parse(mark))));
  const exhausted = await runWith('AGY_ERROR {"status":"RESOURCE_EXHAUSTED","code":429,"retryable":false,"message":"quota exceeded"}\n');
  assert.deepEqual([signedOut.billing.failureClass, exhausted.billing.failureClass], ['auth_required', 'quota_exhausted']);
  const silent = (await runHere(placeOf(t))).report;
  assert.deepEqual([silent.facts.logFacts, silent.startup.matches, silent.billing.failureClass], [null, [], null]);
});

test('the log of agy stays only as a masked copy', async (t) => {
  const place = placeOf(t, { mode: 'F-log-writer' });
  await runHere(place);
  assert.deepEqual(readdirSync(place.folder).sort(), ['agy-log.txt', 'files', 'settings.json']);
  const kept = readFileSync(join(place.folder, 'agy-log.txt'), 'utf8');
  assert.ok(kept.includes('signed in') && !kept.includes('fixture.person') && !kept.includes(place.home), kept);
});

test('programs that cannot be listed are never called stopped', async (t) => {
  const { report } = await runHere(placeOf(t));
  assert.equal(report.writers, report.facts.drain.finalCensus.isRead ? 'stopped' : 'unproven');
});
