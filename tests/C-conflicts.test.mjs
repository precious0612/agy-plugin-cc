// SPDX-License-Identifier: Apache-2.0
/** @file Checks the conflict facts K1 to K11 and the denial sources that the pure attribution derives from synthetic records and run facts. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PART_LABELS,
  SCOPE_LABELS,
  SIGNATURES,
  SOURCE_LABELS,
  attribute,
  denialSources,
  preflight,
  ruleFiles,
  signaturesFor,
} from '../plugins/agy/scripts/lib/agy-conflicts.mjs';
import { forAll, randomString } from './generators.mjs';

const SETTINGS_LABEL = '~/.gemini/antigravity-cli/settings.json';
const ROOT = '/work/repo';
const PROFILES = ['review-read-only', 'task-read-only', 'task-write', 'transfer-seed'];
const UNKNOWN_MODEL = 'invalid model selection (--model "" --effort ""): model old-model is not recognized as a known model or custom model in settings';

const listSummary = (kinds = {}, targetsAll = []) => ({ count: Object.values(kinds).reduce((total, count) => total + count, 0), kinds, targetsAll });

const record = ({ settings = {}, parts = [], environment = {} } = {}) => ({
  schemaVersion: 1,
  digest: 'd',
  readScope: 'review',
  settings: {
    fileLabel: SETTINGS_LABEL,
    present: true,
    readable: true,
    linked: false,
    agentMode: null,
    toolPermission: null,
    allowNonWorkspaceAccess: null,
    enableTerminalSandbox: null,
    artifactReviewPolicy: null,
    disableSlashCommands: null,
    modelProvider: null,
    useG1Credits: null,
    model: null,
    permissions: { allow: listSummary(), ask: listSummary(), deny: listSummary() },
    trustsCwd: false,
    gcpPresent: false,
    ...settings,
  },
  parts,
  environment: { geminiApiKey: false, adcAuth: false, ...environment },
  readErrors: [],
});

const runFacts = (overrides = {}) => ({
  exit: { code: 0, signal: null, spawnError: null },
  conversationId: 'c',
  resultStatus: 'success',
  finishedReason: null,
  structuredOutput: null,
  response: 'done',
  denials: [],
  agyError: null,
  stderrTail: '',
  agyVersion: '1.5.25',
  promptSent: true,
  pluginStop: null,
  confirmation: null,
  ...overrides,
});

const hooksPart = (scope, fileLabel, counts) => ({ part: 'hooks', scope, fileLabel, linked: false, counts });
const mcpPart = (scope, fileLabel, entries) => ({ part: 'mcpServers', scope, fileLabel, linked: false, entries });
const ids = (facts) => facts.map((fact) => fact.id);

test('K1 review: saved toolPermission strict refuses the review before any agy process', () => {
  const [fact] = preflight(record({ settings: { toolPermission: 'strict' } }), 'review-read-only');
  assert.deepEqual(fact, {
    id: 'K1',
    part: 'toolPermission',
    scope: 'user',
    fileLabel: SETTINGS_LABEL,
    confidence: 'exact',
    detection: 'preflight',
    failureClass: 'inherited_config_conflict',
    value: 'strict',
    missingKey: null,
    symptom: null,
    names: [],
  });
});

test('K1 task: saved toolPermission strict refuses the task before any agy process', () => {
  for (const profile of PROFILES) assert.deepEqual(ids(preflight(record({ settings: { toolPermission: 'strict' } }), profile)), ['K1'], profile);
  for (const value of ['request-review', 'always-proceed', 'proceed-in-sandbox', 'unknown', null]) {
    assert.deepEqual(preflight(record({ settings: { toolPermission: value } }), 'task-write'), [], String(value));
  }
});

test('K2 review: modelProvider gemini without GEMINI_API_KEY ends auth_required, names the key', () => {
  const [fact] = preflight(record({ settings: { modelProvider: 'gemini' } }), 'review-read-only');
  assert.deepEqual([fact.id, fact.part, fact.failureClass, fact.missingKey, fact.value, fact.confidence], ['K2', 'modelProvider', 'auth_required', 'GEMINI_API_KEY', 'gemini', 'exact']);
  assert.deepEqual(preflight(record({ settings: { modelProvider: 'gemini' }, environment: { geminiApiKey: true } }), 'review-read-only'), []);
});

test('K2 task: modelProvider gemini without GEMINI_API_KEY ends auth_required, names the key', () => {
  for (const profile of PROFILES) assert.deepEqual(ids(preflight(record({ settings: { modelProvider: 'gemini' } }), profile)), ['K2'], profile);
  assert.deepEqual(preflight(record({ settings: { modelProvider: '' } }), 'task-write'), []);
  assert.deepEqual(ids(preflight(record({ settings: { modelProvider: 'gemini', toolPermission: 'strict' } }), 'task-write')), ['K1', 'K2']);
});

test('K3 review: an unparsable or above-cap CLI settings file refuses the review', () => {
  const [fact] = preflight(record({ settings: { readable: false } }), 'review-read-only');
  assert.deepEqual([fact.id, fact.part, fact.scope, fact.fileLabel, fact.failureClass], ['K3', 'CLI settings file', 'user', SETTINGS_LABEL, 'inherited_config_conflict']);
  assert.deepEqual(preflight(record({ settings: { present: false, readable: false } }), 'review-read-only'), [], 'a missing file runs with the fixed rules');
});

test('K3 task: an unparsable or above-cap CLI settings file refuses read-only and write tasks', () => {
  for (const profile of PROFILES) assert.deepEqual(ids(preflight(record({ settings: { readable: false, toolPermission: null } }), profile)), ['K3'], profile);
});

const stoppedAtInit = (savedPermission) =>
  runFacts({ promptSent: false, pluginStop: { phase: 'before_prompt', reason: 'init_check', signal: 'SIGINT', at: 'x' }, confirmation: { ok: false, problems: [], savedPermission } });

test('K4 review: init reports strict; failed inherited_config_conflict naming toolPermission', () => {
  const [exact] = attribute(stoppedAtInit('strict'), record({ settings: { toolPermission: 'strict' } }), { profile: 'review-read-only' });
  assert.deepEqual([exact.id, exact.part, exact.scope, exact.fileLabel, exact.confidence, exact.value, exact.detection], ['K4', 'toolPermission', 'user', SETTINGS_LABEL, 'exact', 'strict', 'init']);
  const [outside] = attribute(stoppedAtInit('strict'), record(), { profile: 'review-read-only' });
  assert.deepEqual([outside.scope, outside.fileLabel, outside.confidence], ['outside the inheritance record', null, 'candidate']);
});

test('K4 task: init reports strict, always-proceed or proceed-in-sandbox; failed at rule 3', () => {
  for (const value of ['strict', 'always-proceed', 'proceed-in-sandbox']) {
    const facts = attribute(stoppedAtInit(value), record({ settings: { toolPermission: value } }), { profile: 'task-write' });
    assert.deepEqual(facts.map((fact) => [fact.id, fact.value, fact.confidence]), [['K4', value, 'exact']]);
  }
  assert.deepEqual(attribute(stoppedAtInit(null), record(), { profile: 'task-write' }), [], 'another init mismatch is no K4');
  const sent = runFacts({ confirmation: { ok: true, problems: [], savedPermission: 'always-proceed' } });
  assert.deepEqual(attribute(sent, record(), { profile: 'review-read-only' }), [], 'a sent prompt is no K4');
  const bound = { ...stoppedAtInit('strict'), pluginStop: { phase: 'before_prompt', reason: 'startup_bound', signal: 'SIGINT', at: 'x' } };
  assert.deepEqual(attribute(bound, record(), { profile: 'task-write' }), [], 'a stop at the startup bound is no K4');
});

const unknownModelRun = (overrides = {}) =>
  runFacts({ exit: { code: 1, signal: null, spawnError: null }, resultStatus: 'error', response: '', conversationId: '', stderrTail: UNKNOWN_MODEL, promptSent: false, ...overrides });

test('K5 review: unknown-model startup text, no model flag, saved model: model as candidate', () => {
  const [fact] = attribute(unknownModelRun(), record({ settings: { model: 'old-model' } }), { profile: 'review-read-only', model: null });
  assert.deepEqual([fact.id, fact.part, fact.scope, fact.fileLabel, fact.confidence, fact.detection, fact.failureClass], ['K5', 'model', 'user', SETTINGS_LABEL, 'candidate', 'startup', 'inherited_config_conflict']);
  assert.deepEqual(fact.names, ['old-model']);
});

test('K5 task: unknown-model startup text, no model flag, saved model: model as candidate', () => {
  const saved = record({ settings: { model: 'old-model' } });
  assert.deepEqual(ids(attribute(unknownModelRun(), saved, { profile: 'task-write', model: null })), ['K5']);
  assert.deepEqual(attribute(unknownModelRun(), saved, { profile: 'task-write', model: 'pinned' }), [], 'a model flag names the model itself');
  assert.deepEqual(attribute(unknownModelRun(), record(), { profile: 'task-write' }), [], 'no saved model');
  assert.deepEqual(attribute(unknownModelRun({ stderrTail: 'error: other' }), saved, { profile: 'task-write' }), [], 'another text');
  assert.deepEqual(attribute(unknownModelRun({ exit: { code: 0, signal: null }, resultStatus: 'success' }), saved, { profile: 'task-write' }), []);
  assert.deepEqual(attribute(unknownModelRun({ agyVersion: '1.5.19' }), saved, { profile: 'task-write' }), [], 'no signature entry below 1.5.20');
  assert.deepEqual(ids(attribute(unknownModelRun({ agyVersion: 'unknown' }), saved, { profile: 'task-write' })), [], 'an unknown version has no entry');
});

const startupStop = (phase, commands) => ({ stop: { trigger: 'startup', phase }, earlyProcesses: commands.map((command) => ({ identity: { pid: 1, startedAt: 's', command } })) });
const mcpRecord = record({
  parts: [
    mcpPart('user', '~/.gemini/config/mcp_config.json', [{ name: 'slow', transport: 'stdio', command: 'slow-mcp' }, { name: 'web', transport: 'http' }]),
    mcpPart('workspace', './.agents/mcp_config.json', [{ name: 'repo-tool', transport: 'stdio', command: 'repo-mcp' }]),
  ],
});

test('K6 review: startup stop after the prompt with a matched stdio MCP server alive', () => {
  const [fact] = attribute(runFacts(), mcpRecord, { profile: 'review-read-only' }, { supervision: startupStop('after_prompt', ['/usr/local/bin/slow-mcp']) });
  assert.deepEqual([fact.id, fact.part, fact.scope, fact.fileLabel, fact.confidence, fact.detection], ['K6', 'mcpServers', 'user', '~/.gemini/config/mcp_config.json', 'candidate', 'startup stop']);
  assert.deepEqual(fact.names, ['slow']);
});

test('K6 task: startup stop after the prompt with a matched stdio MCP server alive', () => {
  const both = attribute(runFacts(), mcpRecord, { profile: 'task-write' }, { supervision: startupStop('after_prompt', ['slow-mcp', 'repo-mcp.exe']) });
  assert.deepEqual(both.map((fact) => [fact.scope, fact.names]), [['user', ['slow']], ['workspace', ['repo-tool']]]);
  assert.deepEqual(attribute(runFacts(), mcpRecord, { profile: 'task-write' }, { supervision: startupStop('before_prompt', ['slow-mcp']) }), []);
  assert.deepEqual(attribute(runFacts(), mcpRecord, { profile: 'task-write' }, { supervision: startupStop('after_prompt', ['node']) }), [], 'no match');
  assert.deepEqual(attribute(runFacts(), mcpRecord, { profile: 'task-write' }, { supervision: { stop: { trigger: 'stalled', phase: 'after_prompt' }, earlyProcesses: [] } }), []);
});

const HOOK_SIGNATURES = Object.freeze({ '1.5.20': { unknownModel: null, hookError: /hook (?:\w+ )?returned an error/i } });
const hookRun = (text = 'hook PreInvocation returned an error') => runFacts({ exit: { code: 1, signal: null }, resultStatus: 'error', agyError: text });

test('K7 review: hook-error signature names the hooks files, exact for one file', () => {
  const one = record({ parts: [hooksPart('user', '~/.gemini/config/hooks.json', { PreInvocation: 1, Stop: 0 })] });
  const [fact] = attribute(hookRun(), one, { profile: 'review-read-only' }, { signatures: HOOK_SIGNATURES });
  assert.deepEqual([fact.id, fact.part, fact.scope, fact.fileLabel, fact.confidence, fact.value, fact.detection], ['K7', 'hooks', 'user', '~/.gemini/config/hooks.json', 'exact', 'PreInvocation', 'end signal']);
  assert.deepEqual(attribute(hookRun(), one, { profile: 'review-read-only' }), [], 'the shipped table pins no hook-error signature');
  assert.equal(signaturesFor('1.5.25').hookError, null);
});

test('K7 task: hook-error signature names the hooks files, exact for one file', () => {
  const two = record({ parts: [hooksPart('user', '~/.gemini/config/hooks.json', { PreInvocation: 1 }), hooksPart('workspace', './.agents/hooks.json', { PreInvocation: 2 })] });
  const [fact] = attribute(hookRun(), two, { profile: 'task-write' }, { signatures: HOOK_SIGNATURES });
  assert.deepEqual([fact.confidence, fact.fileLabel, fact.names], ['candidate', null, ['~/.gemini/config/hooks.json', './.agents/hooks.json']]);
  const named = attribute(hookRun('hook Stop returned an error'), two, { profile: 'task-write' }, { signatures: HOOK_SIGNATURES })[0];
  assert.deepEqual([named.value, named.scope, named.names], ['Stop', 'outside the inheritance record', []], 'no file defines the named event');
});

const approvalDenial = (tool, stepIndex) => ({ source: 'step', kind: 'approval_unavailable', stepIndex, tool, text: `user denied permission for ${tool}` });

test('K8 review: approval denial of a read inside the repository root ends at rule 9', () => {
  const facts = runFacts({
    response: '',
    denials: [approvalDenial('read_file', 2), { source: 'notice', kind: 'approval_unavailable', text: 'a tool required the read_file permission that headless mode cannot prompt for' }],
    toolSteps: [{ stepIndex: 2, path: `${ROOT}/src/a.js` }],
  });
  const context = { root: ROOT, toolSteps: facts.toolSteps };
  const [fact] = attribute(facts, record({ settings: { permissions: { allow: listSummary(), ask: listSummary({ read_file: 1 }, ['read_file']), deny: listSummary() } } }), { profile: 'review-read-only' }, context);
  assert.deepEqual([fact.id, fact.part, fact.scope, fact.confidence, fact.value, fact.detection], ['K8', 'permissions.ask', 'user', 'exact', 'read_file', 'denial']);
  const candidate = attribute(facts, record({ settings: { permissions: { allow: listSummary(), ask: listSummary({ read_file: 1 }), deny: listSummary() } } }), { profile: 'review-read-only' }, context)[0];
  assert.deepEqual([candidate.scope, candidate.confidence], ['user', 'candidate']);
  const outside = attribute(facts, record(), { profile: 'review-read-only' }, context)[0];
  assert.deepEqual([outside.scope, outside.fileLabel, outside.confidence], ['outside the inheritance record', null, 'candidate']);
  const sources = denialSources(facts.denials, record(), 'review-read-only', context);
  assert.deepEqual(sources.map((source) => source.label), ['inherited conflict', 'inherited conflict'], 'the notice takes the label of its step');
  const contextRead = runFacts({ denials: [approvalDenial('read_file', 1)], toolSteps: [{ stepIndex: 1, path: '/tmp/ctx/diff.patch' }] });
  assert.equal(denialSources(contextRead.denials, record(), 'review-read-only', { root: ROOT, contextDir: '/tmp/ctx', toolSteps: contextRead.toolSteps })[0].label, 'inherited conflict');
  const escaped = denialSources(contextRead.denials, record(), 'review-read-only', { root: ROOT, toolSteps: [{ stepIndex: 1, path: `${ROOT}/../other/a` }] });
  assert.equal(escaped[0].label, 'approval needed', 'a read outside the root needs an approval');
});

test('K8 task: approval denial of a workspace write under task-write ends at task rule 9', () => {
  const write = runFacts({ denials: [approvalDenial('write_file', 3)], toolSteps: [{ stepIndex: 3, path: 'src/new.js' }] });
  const context = { root: ROOT, toolSteps: write.toolSteps };
  assert.deepEqual(ids(attribute(write, record(), { profile: 'task-write' }, context)), ['K8']);
  assert.equal(denialSources(write.denials, record(), 'task-read-only', context)[0].label, 'approval needed', 'the read-only profile allows no write');
  assert.equal(denialSources(write.denials, record(), 'transfer-seed', context)[0].label, 'approval needed', 'the seed allows no action');
  const outside = runFacts({ denials: [approvalDenial('write_file', 3)], toolSteps: [{ stepIndex: 3, path: '/elsewhere/x' }] });
  assert.deepEqual(attribute(outside, record(), { profile: 'task-write' }, { root: ROOT, toolSteps: outside.toolSteps }), [], 'an outside write needs an approval');
});

test('IT4-O10 (a): a task K8 names project and shared ask rules only as candidates', () => {
  const write = runFacts({ denials: [approvalDenial('write_file', 3)], toolSteps: [{ stepIndex: 3, path: `${ROOT}/a` }] });
  const [fact] = attribute(write, record(), { profile: 'task-write' }, { root: ROOT, toolSteps: write.toolSteps });
  assert.deepEqual([fact.scope, fact.confidence], ['outside the inheritance record', 'candidate']);
});

test('K10 review: large rule file, slow start, fallback, hooks count, digest change: notices', () => {
  const parts = [
    { part: 'global rule', scope: 'user', fileLabel: '~/.gemini/GEMINI.md', linked: false, bytes: 30_000, digest: 'x', truncated: true },
    hooksPart('user', '~/.gemini/config/hooks.json', { PreInvocation: 1 }),
    mcpPart('user', '~/.gemini/config/mcp_config.json', [{ name: 'slow', transport: 'stdio', command: 'slow-mcp' }]),
  ];
  const facts = attribute(runFacts({ modeFallback: true, logFacts: { hooksFiles: 2 } }), record({ parts }), { profile: 'review-read-only' }, { firstStepDelayMs: 16_000 });
  assert.deepEqual(facts.map((fact) => [fact.id, fact.symptom, fact.failureClass]), [
    ['K10', 'rule_file_large', null],
    ['K10', 'slow_start', null],
    ['K10', 'mode_fallback', null],
    ['K10', 'hooks_count_differs', null],
  ]);
  assert.deepEqual(facts[1].names, ['slow']);
});

test('K10 task: large rule file, slow start, fallback, hooks count, digest change: notices', () => {
  const quiet = attribute(runFacts({ logFacts: { hooksFiles: 0 } }), record(), { profile: 'task-write' }, { firstStepDelayMs: 14_000 });
  assert.deepEqual(quiet, [], 'a fast start, a matching hooks count and no large rule add nothing');
  const noResult = attribute(runFacts({ resultStatus: null }), record(), { profile: 'task-write' }, { firstStepDelayMs: 20_000 });
  assert.deepEqual(noResult, [], 'a run without its result gets no slow-start notice');
});

test('K11 review: a user deny rule denial keeps soft_denied, degraded, source user deny rule', () => {
  const denial = { source: 'step', kind: 'deny_rule', stepIndex: 2, tool: 'read_file', text: `Permission denied for read_file(${ROOT}/secret.txt). Matches user-configured deny rule.` };
  const withRule = record({ settings: { permissions: { allow: listSummary(), ask: listSummary(), deny: listSummary({ read_file: 1 }) } } });
  const [source] = denialSources([denial], withRule, 'review-read-only', { root: ROOT });
  assert.deepEqual(source, { denial: 0, label: 'user deny rule', allowRule: null, conflict: null });
  assert.deepEqual(attribute(runFacts({ denials: [denial] }), withRule, { profile: 'review-read-only' }, { root: ROOT }), [], 'K11 is no conflict');
});

test('IT4 check Denial sources: six fixtures cover the six source labels', () => {
  const withReadDeny = record({ settings: { permissions: { allow: listSummary(), ask: listSummary(), deny: listSummary({ read_file: 1 }) } } });
  const denials = [
    { source: 'step', kind: 'deny_rule', stepIndex: 1, tool: 'write_file', text: `Permission denied for write_file(${ROOT}/a). Matches user-configured deny rule.` },
    { source: 'step', kind: 'deny_rule', stepIndex: 2, tool: 'read_file', text: `Permission denied for read_file(${ROOT}/b). Matches user-configured deny rule.` },
    { source: 'step', kind: 'deny_rule', stepIndex: 3, tool: 'run_command', text: 'Permission denied for unsandboxed(make). Matches user-configured deny rule.' },
    { source: 'notice', kind: 'approval_unavailable', text: 'command(git push) needs an approval that headless mode cannot get; add command(git push) to permissions.allow' },
    approvalDenial('read_file', 5),
    { source: 'request', kind: 'request_rejected', stepIndex: 6, tool: 'command', text: 'rejected command', continued: true },
  ];
  const context = { root: ROOT, toolSteps: [{ stepIndex: 5, path: `${ROOT}/c` }] };
  const sources = denialSources(denials, withReadDeny, 'review-read-only', context);
  assert.deepEqual(sources.map((source) => source.label), ['profile', 'user deny rule', 'other scope', 'approval needed', 'inherited conflict', 'answer table']);
  assert.equal(sources[3].allowRule, 'command(git push)');
  assert.equal(sources[4].conflict.id, 'K8');
  assert.deepEqual(sources.map((source) => source.denial), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(new Set(sources.map((source) => source.label)), new Set(SOURCE_LABELS));
  assert.equal(denialSources([denials[0]], record(), 'task-write', context)[0].label, 'other scope', 'task-write holds no fixed deny rule');
  assert.equal(denialSources([denials[0]], record(), 'transfer-seed', context)[0].label, 'profile', 'the seed overlay denies writes');
});

test('denial sources label every generated denial once, and only an inherited conflict carries a fact', () => {
  const kinds = ['deny_rule', 'approval_unavailable', 'request_rejected', 'other'];
  const tools = ['read_file', 'write_file', 'run_command', 'command', undefined];
  forAll(400, 53, (random) => {
    const pick = (items) => items[Math.floor(random() * items.length)];
    const denials = Array.from({ length: Math.floor(random() * 6) }, (_, index) => ({
      source: pick(['step', 'notice', 'denied_actions']),
      kind: pick(kinds),
      stepIndex: random() < 0.7 ? index : undefined,
      tool: pick(tools),
      text: randomString(random, 'abc read_file()/.* ', 40),
    }));
    const toolSteps = denials.map((_, index) => ({ stepIndex: index, path: random() < 0.5 ? `${ROOT}/x${index}` : `/other/${index}` }));
    const profile = pick(PROFILES);
    const sources = denialSources(denials, record(), profile, { root: ROOT, toolSteps });
    assert.equal(sources.length, denials.length);
    for (const source of sources) {
      assert.ok(SOURCE_LABELS.includes(source.label));
      assert.equal(source.conflict !== null, source.label === 'inherited conflict');
      if (source.conflict) {
        assert.ok(PART_LABELS.includes(source.conflict.part));
        assert.ok(SCOPE_LABELS.includes(source.conflict.scope));
      }
    }
    if (profile === 'transfer-seed') assert.ok(sources.every((source) => source.label !== 'inherited conflict'));
  });
});

test('every derived fact uses the fixed part and scope labels', () => {
  forAll(200, 59, (random) => {
    const settings = { toolPermission: random() < 0.3 ? 'strict' : null, modelProvider: random() < 0.3 ? 'gemini' : null, readable: random() < 0.8, model: random() < 0.5 ? 'm' : null };
    const built = record({ settings, parts: [mcpPart('user', '~/m', [{ name: randomString(random, 'ab<>', 6), transport: 'stdio', command: 'x' }])] });
    const facts = [
      ...preflight(built, 'task-write'),
      ...attribute(random() < 0.5 ? stoppedAtInit('strict') : unknownModelRun(), built, { profile: 'task-write' }, { supervision: startupStop('after_prompt', ['x']), firstStepDelayMs: 20_000 }),
    ];
    for (const fact of facts) {
      assert.ok(PART_LABELS.includes(fact.part), fact.part);
      assert.ok(SCOPE_LABELS.includes(fact.scope), fact.scope);
      assert.ok(['exact', 'candidate'].includes(fact.confidence));
    }
  });
});

test('the rule files of every scope count for the K9 candidates', () => {
  const parts = [
    { part: 'global rule', scope: 'user', fileLabel: '~/.gemini/AGENTS.md', bytes: 10, truncated: false },
    { part: 'workspace rule', scope: 'workspace', fileLabel: './AGENTS.md', bytes: 10, truncated: false },
    { part: 'workspace rule', scope: 'workspace', fileLabel: './.agents/rules/', counts: { entries: 3 } },
    { part: 'agy plugin', scope: 'agy plugin', fileLabel: '~/.gemini/config/plugins/p/', entries: [{ name: 'p', enabled: true }], counts: { rules: 2, agents: 1 } },
    hooksPart('user', '~/h', { Stop: 1 }),
  ];
  assert.equal(ruleFiles(record({ parts })).count, 7);
  assert.equal(ruleFiles(record()).count, 0);
  assert.ok(Object.isFrozen(SIGNATURES));
});
