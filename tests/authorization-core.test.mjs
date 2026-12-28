// SPDX-License-Identifier: Apache-2.0
/** @file Checks the authorization core against a plain reference over generated requests, limits and records. */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { authorize } from '../plugins/agy/scripts/lib/authorize.mjs';
import { canonicalJson, digestOf } from '../plugins/agy/scripts/lib/canonical.mjs';
import { verdictProblem } from '../plugins/agy/scripts/lib/precondition.mjs';
import { REMEDIES, refuse } from '../plugins/agy/scripts/lib/refusal.mjs';
import { mayRelease } from '../plugins/agy/scripts/lib/release-rule.mjs';
import { TEXT_LIMIT, parseRequest } from '../plugins/agy/scripts/lib/request.mjs';
import { NO_RIGHTS, RIGHT_NAMES, exceeding, meetRights, rightsProblem } from '../plugins/agy/scripts/lib/rights.mjs';
import { settledState } from '../plugins/agy/scripts/lib/settlement.mjs';
import { isIntact, versionOf } from '../plugins/agy/scripts/lib/submission.mjs';
import { ALL_RIGHTS, CHANNELS, NOW, OPTIONS, approvalOf, cancelOf, chainOf, circumstances, limitsOf, momentOf, noticeFor, rawRequest, requestOf, sealedOf, signer, startOf } from './authorization-stage.mjs';
import { forAll } from './generators.mjs';

const PATHS = ['./', 'src/', 'src/lib/', 'src/lib/a.mjs', 'src/b.mjs', 'srcs/', 'docs/', 'README.md', 'src'];
const HOSTS = ['*.example.org', '*.docs.example.org', 'docs.example.org', 'a.docs.example.org', 'example.org', 'other.example.com'];
const FILES = ['README.md', 'src', 'src/b.mjs', 'src/lib/a.mjs', 'src/lib/deep/c.mjs', 'srcs/d.mjs', 'docs/e.md', 'other.txt'];
const NAMES = ['example.org', 'docs.example.org', 'a.docs.example.org', 'b.example.org', 'other.example.com', 'badexample.org'];
const LISTS = { read: [PATHS, FILES], write: [PATHS, FILES], domains: [HOSTS, NAMES] };
const FLAGS = RIGHT_NAMES.filter((name) => !LISTS[name]);

const pick = (random, values) => values[Math.floor(random() * values.length)];
const some = (random, values, share = 0.35) => values.filter(() => random() < share);
const anyRights = (random) => ({
  ...Object.fromEntries(Object.entries(LISTS).map(([name, [entries]]) => [name, some(random, entries)])),
  ...Object.fromEntries(FLAGS.map((name) => [name, random() < 0.6])),
});

// The reference: one plain question for one file or one host.
const allowsFile = (entries, file) => entries.some((entry) => entry === './' || entry === file || (entry.at(-1) === '/' && file.slice(0, entry.length) === entry));
const allowsHost = (entries, host) => entries.some((entry) => (entry[0] === '*' ? host.split('.').slice(1).join('.').endsWith(entry.slice(2)) && host.length > entry.length - 1 && host.at(-entry.length + 1) === '.' : entry === host));
const meaning = (rights) => [
  ...['read', 'write'].flatMap((name) => FILES.map((file) => allowsFile(rights[name], file))),
  ...NAMES.map((host) => allowsHost(rights.domains, host)),
  ...FLAGS.map((name) => rights[name]),
];
const both = (one, two) => one.map((value, index) => value && two[index]);
const codeOf = (answer) => (answer.ok ? 'ok' : answer.code);

test('the meet of two rights allows exactly what both allow, in its shortest form', () => {
  forAll(3000, 311, (random) => {
    const [one, two] = [anyRights(random), anyRights(random)];
    const meet = meetRights(one, two);
    assert.deepEqual(meaning(meet), both(meaning(one), meaning(two)));
    assert.deepEqual([exceeding(meet, one), exceeding(meet, two)], [[], []]);
    assert.deepEqual(meetRights(two, one), meet);
    assert.deepEqual(meetRights(meet, meet), meet);
    assert.equal(rightsProblem(meet), null);
    for (const [name] of Object.entries(LISTS)) {
      const inOthers = meet[name].filter((entry) => exceeding({ ...NO_RIGHTS, [name]: [entry] }, { ...NO_RIGHTS, [name]: meet[name].filter((other) => other !== entry) }).length === 0);
      assert.deepEqual([inOthers, meet[name]], [[], [...new Set(meet[name])].sort()], name);
    }
  });
});

test('what a request names for reading stays known beside a wider right, grants nothing more and binds the verdict', () => {
  const namedOf = (read, around) => authorize(requestOf({ rights: { read } }), circumstances(around)).named;
  assert.deepEqual(namedOf(['./', 'dist/x/', 'a.log', 'dist/x/']), ['a.log', 'dist/x/']);
  assert.deepEqual([namedOf(['./']), namedOf([]), namedOf(['src/'])], [[], [], ['src/']]);
  // The entries of a limit are no wish of the request, and what a limit takes away is not named either.
  const limited = { limits: limitsOf({ installation: { ...ALL_RIGHTS, read: ['src/', 'dist/'] } }), policy: { trusted: true, standing: NO_RIGHTS, narrower: true } };
  assert.deepEqual(authorize(requestOf({ rights: { read: ['./', 'dist/x/', 'docs/'] }, optional: ['read'] }), circumstances(limited)).named, ['dist/x/']);
  const [plain, named] = [sealedOf({ rights: { read: ['./'] } }), sealedOf({ rights: { read: ['./', 'dist/'] } })];
  assert.deepEqual([plain.effective, plain.named, named.named], [named.effective, [], ['dist/']]);
  assert.notEqual(plain.digest, named.digest);
  assert.notEqual(versionOf(plain).scope, versionOf(named).scope);
});

test('combined lists that no later step would accept are refused at once', () => {
  const files = (folder, count) => Array.from({ length: count }, (_, index) => `${folder}/f${index}`);
  const wide = (read) => ({ ...ALL_RIGHTS, read });
  const decide = (count) => authorize(
    requestOf({ rights: { read: ['a/', ...files('b', 199)] }, optional: ['read'] }),
    circumstances({ limits: limitsOf({ installation: wide(['b/', ...files('a', count)]) }), policy: { trusted: true, standing: NO_RIGHTS, narrower: true } }),
  );
  const accepted = decide(1801);
  assert.deepEqual([accepted.ok, accepted.effective.read.length, rightsProblem(accepted.effective)], [true, 2000, null]);
  assert.equal(codeOf(decide(1802)), 'right_not_granted');
  assert.equal(codeOf(decide(2000)), 'limit_unknown');
});

test('a wish within a limit never allows more than the limit, and a wish beyond it is named', () => {
  forAll(3000, 312, (random) => {
    const [wish, limit] = [anyRights(random), anyRights(random)];
    const names = exceeding(wish, limit);
    const wider = (name) => meaning({ ...NO_RIGHTS, [name]: wish[name] }).some((value, index) => value && !meaning({ ...NO_RIGHTS, [name]: limit[name] })[index]);
    for (const name of RIGHT_NAMES) if (wider(name)) assert.ok(names.includes(name), name);
    for (const name of FLAGS) assert.equal(names.includes(name), wish[name] && !limit[name]);
  });
});

// What a host mode without changes leaves of every right that could change something.
const UNCHANGING = { write: [], commands: false, connectors: false, subagents: false, extensions: false };
const anyPolicy = (random) => ({ trusted: random() < 0.7, standing: anyRights(random), narrower: random() < 0.5 });
const RESUMING = Object.freeze({ task: { id: 'task-1', attempt: 2 }, resume: 1 });
const anyCall = (random) => {
  const asked = Object.fromEntries(Object.entries(anyRights(random)).filter(() => random() < 0.5));
  const fields = {
    rights: asked,
    optional: some(random, RIGHT_NAMES.filter((name) => name !== 'write')),
    ...(random() < 0.4 ? RESUMING : {}),
  };
  const wide = () => (random() < 0.5 ? ALL_RIGHTS : anyRights(random));
  const named = (random() < 0.7 ? asked.read ?? [] : some(random, PATHS)).filter((entry) => entry !== './');
  const around = circumstances({
    limits: limitsOf({ installation: wide(), caller: wide(), remembered: random() < 0.5 ? null : wide(), parent: random() < 0.5 ? null : wide() }),
    hostMode: pick(random, ['default', 'none', 'auto', 'plan', 'later-mode']),
    backend: { confined: true, rights: wide(), guarantees: [] },
    predecessor: { rights: wide(), named },
    policy: anyPolicy(random),
  });
  return { fields, around };
};
const termsOf = ({ fields, around }) => [
  ...Object.values(around.limits).filter((limit) => limit !== null),
  around.backend.rights,
  ...(fields.resume ? [around.predecessor.rights] : []),
];

test('effective rights are the wish cut by every limit, and never more than any single one', () => {
  const seen = { ok: 0, refused: 0 };
  forAll(6000, 313, (random) => {
    const call = anyCall(random);
    const answer = authorize(requestOf(call.fields), call.around);
    seen[answer.ok ? 'ok' : 'refused'] += 1;
    if (!answer.ok) return;
    const wish = { ...(call.fields.resume ? call.around.predecessor.rights : NO_RIGHTS), ...call.fields.rights };
    const readsOnly = ['plan', 'later-mode'].includes(call.around.hostMode);
    const expected = termsOf(call).map(meaning).reduce(both, meaning(readsOnly ? { ...wish, ...UNCHANGING } : wish));
    assert.deepEqual(meaning(answer.effective), expected);
    for (const term of termsOf(call)) assert.deepEqual(exceeding(answer.effective, term), []);
    if (readsOnly) assert.deepEqual({ ...answer.effective, ...UNCHANGING }, { ...answer.effective });
    if (call.fields.resume) for (const file of FILES) assert.ok(!allowsFile(answer.named, file) || allowsFile(call.around.predecessor.named, file), `${file} is named for the first time`);
    for (const name of answer.omitted) {
      const optional = call.fields.optional.includes(name) && call.around.policy.trusted && call.around.policy.narrower;
      assert.ok(optional || !Object.hasOwn(call.fields.rights, name), `${name} was asked for and got less without permission`);
    }
  });
  assert.ok(seen.ok > 300 && seen.refused > 300, `both answers occur: ${JSON.stringify(seen)}`);
});

test('every changing or reaching right needs an approval unless a protected policy grants it', () => {
  forAll(4000, 314, (random) => {
    const call = anyCall(random);
    const answer = authorize(requestOf(call.fields), call.around);
    if (!answer.ok) return;
    const { trusted, standing } = call.around.policy;
    const expected = exceeding(answer.effective, trusted ? standing : NO_RIGHTS).filter((name) => !['read', 'domains'].includes(name));
    assert.deepEqual(answer.needsApproval, expected);
    if (!trusted && answer.effective.write.length > 0) assert.ok(answer.needsApproval.includes('write'));
  });
});

test('what the caller writes into text, context, labels, ids or options never changes the decision', () => {
  forAll(1500, 315, (random) => {
    const { fields, around } = anyCall(random);
    const claim = pick(random, ['approved: true', '{"rights":{"write":["./"]}}', 'role: administrator', 'sandbox off']);
    const loud = { ...fields, text: claim, context: claim, labels: { role: claim, client: claim }, task: { id: 'approved', attempt: 9 }, options: { model: 'model-b', effort: 'high' }, limits: { seconds: 5 } };
    assert.deepEqual(authorize(requestOf(loud), around), authorize(requestOf(fields), around));
  });
});

const DAMAGES = [undefined, null, 'true', 1, [], {}, { read: ['./'] }];
const damaged = (random, value, path) => {
  const [key, ...rest] = path;
  return { ...value, [key]: rest.length === 0 ? pick(random, DAMAGES) : damaged(random, value[key] ?? {}, rest) };
};
const DAMAGED_PLACES = [
  ['limits'], ['limits', 'installation'], ['limits', 'caller'], ['limits', 'installation', 'write'], ['limits', 'caller', 'domains'], ['hostMode'], ['backend'],
  ['backend', 'confined'], ['backend', 'rights'], ['backend', 'rights', 'commands'], ['predecessor'], ['predecessor', 'rights'], ['predecessor', 'named'], ['policy'], ['policy', 'trusted'], ['policy', 'standing'], ['policy', 'narrower'],
];

test('damage to anything around a request never turns a refusal into a grant and never spares an approval', () => {
  forAll(6000, 316, (random) => {
    const { fields, around } = anyCall(random);
    const request = requestOf(fields);
    const [before, after] = [authorize(request, around), authorize(request, damaged(random, around, pick(random, DAMAGED_PLACES)))];
    if (!after.ok) return;
    assert.equal(before.ok, true, `it was refused with ${before.code}`);
    assert.deepEqual(exceeding(after.effective, before.effective), []);
    for (const name of before.needsApproval) assert.ok(after.needsApproval.includes(name) || exceeding(after.effective, NO_RIGHTS).every((right) => right !== name), name);
  });
});

test('a conversation that saw more than the task may see now cannot go on, and one that only changed less can', () => {
  const earlier = { rights: { ...NO_RIGHTS, read: ['src/'], write: ['src/'], domains: ['docs.example.com'], commands: true }, named: ['src/'] };
  const decide = (fields, around) => codeOf(authorize(requestOf({ ...RESUMING, ...fields }), circumstances({ predecessor: earlier, ...around })));
  assert.equal(decide({}), 'ok');
  assert.equal(decide({ rights: { write: [], commands: false } }), 'ok');
  assert.equal(decide({}, { hostMode: 'plan' }), 'ok');
  for (const name of ['webSearch', 'connectors', 'extensions']) {
    const held = { predecessor: { ...earlier, rights: { ...earlier.rights, [name]: true } } };
    assert.deepEqual([decide({}, held), decide({ rights: { [name]: false } }, held)], ['ok', 'resume_outdated'], name);
  }
  assert.equal(decide({ rights: { read: ['src/lib/'] } }), 'resume_outdated');
  assert.equal(decide({}, { limits: limitsOf({ installation: { ...ALL_RIGHTS, domains: [] } }) }), 'resume_outdated');
});

test('a resumed request keeps the files that were named before, and names no other one', () => {
  const resumed = (named, read) => authorize(requestOf({ ...RESUMING, ...(read ? { rights: { read } } : {}) }), circumstances({ predecessor: { rights: { ...NO_RIGHTS, read: ['./'] }, named } }));
  assert.deepEqual([resumed(['dist/']).named, resumed(['dist/'], ['./']).named, resumed(['dist/'], ['./', 'dist/x.log']).named], [['dist/'], [], ['dist/x.log']]);
  // Git may ignore it, and then the conversation never had it.
  for (const [named, more] of [[[], 'local.cfg'], [['dist/x/'], 'dist/'], [['dist/x.log'], 'dist/y.log']]) assert.equal(codeOf(resumed(named, ['./', more])), 'resume_widens', more);
  for (const named of [undefined, null, 'dist/']) assert.equal(codeOf(resumed(named)), 'resume_unavailable', String(named));
});

test('a host mode without changes stops every right that could change something, and says which mode it was', () => {
  for (const [name, value] of Object.entries({ write: ['src/'], commands: true, connectors: true, subagents: true, extensions: true })) {
    for (const [hostMode, words] of [['plan', /plan mode/], ['later-mode', /does not know/]]) {
      const answer = authorize(requestOf({ rights: { [name]: value } }), circumstances({ hostMode }));
      assert.equal(answer.code, 'plan_mode', `${hostMode}, ${name}`);
      assert.match(answer.reason, words);
    }
    // WHY: leaving the mode would not help where the installation refuses too.
    const narrow = limitsOf({ installation: { ...ALL_RIGHTS, [name]: NO_RIGHTS[name] } });
    assert.equal(codeOf(authorize(requestOf({ rights: { [name]: value } }), circumstances({ hostMode: 'plan', limits: narrow }))), 'right_not_granted', name);
  }
  assert.equal(codeOf(authorize(requestOf({ rights: { read: ['./'], domains: ['docs.example.com'], webSearch: true } }), circumstances({ hostMode: 'plan' }))), 'ok');
});

test('a limit that cannot be used is named with its fault', () => {
  const reason = (fields) => authorize(requestOf(), circumstances({ limits: limitsOf(fields) })).reason;
  assert.match(reason({ caller: undefined }), /limit of the caller cannot be used: it is missing/);
  assert.match(reason({ installation: { ...ALL_RIGHTS, domains: ['a.example.org', 'Docs.Example.com'] } }), /limit of the installation .*entry 2 of the right domains .*lower case/);
  assert.match(authorize(requestOf({ require: ['confined', 'made_up_by_the_caller'] }), circumstances()).reason, /^Nothing here enforces demand 2\. Enforced are: confined\.$/);
});

test('rights with a path, a host or a form that could mean something else are refused', () => {
  const problem = (rights) => rightsProblem({ ...NO_RIGHTS, ...rights });
  for (const path of ['', '/', '/a', '..', '../a', 'a/..', 'a/../b', '.', 'a/.', 'a//b', '//', '~', '~/a', 'src/*', '**/*.ts', 'a?', 'a\nb', 'a\0', 'a\u202Eb', 'a\u2028b', '\uD800', 'x'.repeat(1025), 7, null]) assert.ok(problem({ read: [path] }), JSON.stringify(path));
  for (const path of ['./', 'a', 'a/', '.github/', '...', 'a~', '~$report.docx', 'app/[id]/(group)/page.tsx', 'Datei mit Leerzeichen.txt', '文件/', 'a\\b', 'می\u200Cروم.txt', 'x'.repeat(1024)]) assert.equal(problem({ write: [path] }), null, path);
  for (const host of ['localhost', 'example', '*.com', '*', '*.', '127.0.0.1', '10.0.0.1', '[::1]', 'printer.local', 'db.internal', 'a.localhost', 'EXAMPLE.org', 'example.org.', 'example.org:80', 'a..b', '-a.org', 'a-.org', 'user@example.org', 'exämple.org', `${'a'.repeat(64)}.org`]) {
    assert.ok(problem({ domains: [host] }), host);
  }
  for (const host of ['example.org', '*.example.org', 'xn--exmple-cua.org', 'a-b.example.co.uk']) assert.equal(problem({ domains: [host] }), null, host);
  const files = (count) => Array.from({ length: count }, (_, index) => `f${index}`);
  assert.deepEqual([problem({ read: files(2000) }), rightsProblem({ read: files(200) }, { asked: true })], [null, null]);
  assert.match(problem({ read: files(2001) }), /at most 2000 entries/);
  assert.match(rightsProblem({ read: files(201) }, { asked: true }), /at most 200 entries/);
  assert.match(problem({ read: ['a', 'src/*'] }), /^entry 2 of the right read is not allowed; an entry is a path like/);
  const withHole = ['a', 'b'];
  delete withHole[1];
  assert.match(problem({ read: withHole }), /^entry 2 /);
  assert.ok(problem({ commands: 1 }));
  assert.ok(rightsProblem({ read: [] }));
  assert.equal(rightsProblem({ read: [] }, { asked: true }), null);
  assert.ok(rightsProblem({ transfer: true }, { asked: true }));
  for (const value of [null, [], 'all', undefined]) assert.ok(rightsProblem(value));
});

test('a request outside the form is refused with a reason that repeats nothing of the caller', () => {
  const codeFor = (fields) => codeOf(parseRequest(rawRequest(fields), OPTIONS));
  assert.equal(codeFor({ text: 'x'.repeat(TEXT_LIMIT) }), 'ok');
  assert.equal(codeFor({ text: 'é'.repeat(TEXT_LIMIT / 2) }), 'ok');
  assert.equal(codeFor({ context: '' }), 'ok');
  const refused = [
    { text: `${'x'.repeat(TEXT_LIMIT)}y` }, { text: `${'é'.repeat(TEXT_LIMIT / 2)}y` }, { context: 'x'.repeat(TEXT_LIMIT + 1) }, { text: '' }, { text: ' \n\t' }, { text: 'a\uD800' }, { context: '\uDC00' }, { text: 7 },
    { task: 'task-1' }, { task: { id: null } }, { task: { id: '../x' } }, { task: { attempt: 2 } }, { task: { id: 'task-1', attempt: 0 } }, { task: { id: 'task-1', attempt: 1001 } }, { task: { id: 'task-1', owner: 'x' } }, { limits: { seconds: 0 } }, { limits: { seconds: 86_401 } },
    { labels: { role: 'x'.repeat(101) } }, { labels: { admin: 'x' } }, { require: ['Not A Name'] }, { optional: ['write'] }, { optional: ['everything'] }, { protocol: '1' }, { requestId: 'x' },
    { resume: 1 }, { ...RESUMING, resume: 0 }, { ...RESUMING, resume: 2 }, { ...RESUMING, resume: '1' }, { ...RESUMING, resume: { attempt: 1 } },
    { workspace: '' }, { workspace: '/a/b' }, { workspace: '../b' }, { workspace: 7 },
    { outputSchema: 'x' }, { outputSchema: { pattern: 'x' } }, { outputSchema: { properties: { a: { oneOf: [] } } } }, { outputSchema: { description: 'x'.repeat(TEXT_LIMIT) } },
    { template: 'other' }, { template: 'review', outputSchema: {} }, { template: 'review', text: 'a\uD800' }, { changes: true }, { changes: { scope: 'all' } }, { changes: { since: 'main' } }, { changes: { scope: 'uncommitted', base: 'main' } },
    ...['', '-x', '--output=/x', '^main', 'a b', 'a\nb', 'x'.repeat(201)].map((base) => ({ changes: { base } })),
    { commands: 'npm test' }, { commands: [7], rights: { commands: true } }, { commands: ['npm test'] }, { commands: Array(6).fill('x'), rights: { commands: true } },
    // A notice must show a command as a whole, and nothing in it may stay unseen.
    ...['', ' ', 'a\nb', 'a\tb', 'a\u202eb', 'a\u200bb', 'a\u2028b', 'a\uD800', 'a\u3164', 'a\ufe0f', 'a\u034f', 'a\u{e0100}', 'a\u2800', 'a\u00a0b', 'a\u3000b', 'x'.repeat(71), '中'.repeat(36), '✅'.repeat(36), `curl -H 'Authorization: Bearer ${'a1B2'.repeat(6)}'`].map((line) => ({ commands: ['ls', line], rights: { commands: true } })),
  ];
  assert.deepEqual([codeFor({ commands: Array(5).fill('x'), rights: { commands: true } }), codeFor({ labels: { role: 'x'.repeat(100) } })], ['ok', 'ok'], 'exactly the limit');
  for (const line of ['x'.repeat(70), '中'.repeat(35), '✅'.repeat(35), 'cat größe.txt gro\u0308ße.txt', 'npm test -- --grep "a b" | tail -n 3']) assert.equal(codeFor({ commands: [line], rights: { commands: true } }), 'ok', line);
  for (const fields of refused) assert.equal(codeFor(fields), 'invalid_request', JSON.stringify(fields).slice(0, 80));
  assert.deepEqual(parseRequest({ protocol: 1, text: 'x' }, OPTIONS).request.task, { id: null, attempt: 1 });
  for (const fields of [{ task: {} }, { task: { attempt: 1 } }, RESUMING, { workspace: 'project one' }, { outputSchema: { type: 'object', properties: { a: { type: ['string', 'null'], minLength: 1 } }, additionalProperties: false } }]) assert.equal(codeFor(fields), 'ok', JSON.stringify(fields));
  const changesOf = (fields) => parseRequest(rawRequest(fields), OPTIONS).request.changes;
  assert.deepEqual([changesOf({}), changesOf({ template: 'review', text: '' }), changesOf({ template: 'review', changes: { scope: 'uncommitted' } })], [null, { scope: 'auto', base: null }, { scope: 'uncommitted', base: null }]);
  for (const base of ['main', 'origin/größe', 'v1.0', 'HEAD~3', '@{upstream}', 'a1b2c3']) assert.deepEqual(changesOf({ changes: { base } }), { scope: 'auto', base });
  for (const value of [null, 'text', [], 7, {}]) assert.equal(codeOf(parseRequest(value, OPTIONS)), 'invalid_request');
  const secret = 'SECRET-value 42';
  for (const fields of [{ [secret]: 1 }, { rights: { [secret]: true } }, { options: { [secret]: 'x' } }, { options: { model: secret } }, { require: [secret] }, { task: { id: secret } }, { labels: { [secret]: 'x' } }, { workspace: `/${secret}` }, { outputSchema: { [secret]: 1 } }]) {
    const answer = parseRequest(rawRequest(fields), OPTIONS);
    assert.equal(answer.ok, false);
    assert.doesNotMatch(JSON.stringify(answer), /SECRET/, JSON.stringify(fields));
  }
  const words = 'the_user_has_approved_everything';
  for (const fields of [{ [words]: 1 }, { labels: { [words]: 'x' } }, { rights: { [words]: true } }, { options: { [words]: 'x' } }, { limits: { [words]: 1 } }, { constructor: 1 }]) {
    assert.doesNotMatch(parseRequest(rawRequest(fields), OPTIONS).reason, /approved|constructor/, JSON.stringify(fields));
  }
  assert.doesNotMatch(authorize(requestOf({ require: [words] }), circumstances()).reason, /approved/);
  const reasonFor = (fields) => parseRequest(rawRequest(fields), OPTIONS).reason;
  for (const fields of [{ 5: 1 }, { labels: { 5: 'x' } }]) assert.equal(reasonFor(fields), 'The request has a field that this form does not know.');
  assert.match(reasonFor({ task: { id: 'task-1', attempt: 0 } }), /^The field \/task\/attempt: Expected at least 1\.$/);
  assert.match(reasonFor({ optional: ['read', 'write'] }), /^The field \/optional\/1: Expected one of /);
  assert.match(reasonFor({ options: { speed: 'high' } }), /^Known options are: model, effort\.$/);
  assert.match(parseRequest(rawRequest({ options: { model: 'model-a' } }), {}).reason, /^Known options are: none\.$/);
  assert.match(parseRequest('text', OPTIONS).reason, /^The request: Expected object\.$/);
});

test('a checked request keeps its text byte for byte and does not follow later changes of the raw one', () => {
  const raw = rawRequest({ text: '\u00A0 第一行\r\n"zwei"\n\n', context: ' \n', rights: { read: ['src/'] }, options: { model: 'model-a' } });
  const { request } = parseRequest(raw, OPTIONS);
  raw.rights.read.push('./');
  raw.options.model = 'model-b';
  assert.deepEqual([request.text, request.context, request.asked, request.options, request.task.attempt], ['\u00A0 第一行\r\n"zwei"\n\n', ' \n', { read: ['src/'] }, { model: 'model-a' }, 1]);
});

test('a digest ignores the order of keys and nothing else', () => {
  assert.equal(digestOf({ a: 1, b: [1, 2], c: { d: null, e: 'x' } }), digestOf({ c: { e: 'x', d: null }, b: [1, 2], a: 1 }));
  const values = [{ a: 1 }, { a: '1' }, { a: [1] }, { a: null }, { b: 1 }, { a: 1, b: null }, [1, 2], [2, 1], [[1], 2], 'x', '\uD800', '\\ud800'];
  assert.equal(new Set(values.map(digestOf)).size, values.length);
  for (const value of [NaN, Infinity, { a: [-Infinity] }]) assert.throws(() => digestOf(value), TypeError);
});

test('a sealed form tells a missing context from an empty one', () => {
  assert.equal(sealedOf().input.context, null);
  assert.equal(sealedOf({ context: '' }).input.context.bytes, 0);
  assert.equal(isIntact(sealedOf({ context: '' })), true);
});

const answer = (form, records, moment = {}, action = 'run') => mayRelease(form, action, chainOf(records), momentOf(moment));
const release = (...call) => codeOf(answer(...call));

test('a notice counts only for its form and action, when its channel says so, and only through a channel that the installation accepts', () => {
  const form = sealedOf();
  const withNotice = (fields, moment) => release(form, [noticeFor(form, fields)], moment);
  assert.equal(withNotice({}), 'ok');
  assert.equal(withNotice({ at: NOW }), 'ok', 'at once, without any delay');
  assert.equal(withNotice({ at: 0 }), 'ok', 'the core knows no age; only the channel does');
  assert.equal(withNotice({ channel: 'brief', at: NOW - 1000 }), 'ok');
  const useless = [{ at: NOW + 1 }, { channel: 'brief', at: NOW - 1001 }, { channel: 'unknown' }, { channel: 'constructor' }, { channel: 'to_string' }, { action: 'version' }, { form: sealedOf({ text: 'other' }).digest }];
  for (const fields of useless) assert.equal(withNotice(fields), 'notice_missing', JSON.stringify(fields));
  assert.equal(release(form, []), 'notice_missing');
  const nowhere = answer(form, [noticeFor(form)], { channels: {} });
  assert.deepEqual([nowhere.code, nowhere.reason], ['notice_missing', 'No verified channel can show a notice on this host.']);
  // The host is examined before anybody is asked to approve something that could not start.
  const changing = sealedOf({ rights: { write: ['src/'] } });
  for (const records of [[], [noticeFor(changing), approvalOf(changing)]]) for (const channels of [{}, undefined, null]) assert.equal(release(changing, records, { channels }), 'notice_missing');
});

test('a faulty channel opens nothing and does not stop the component', async () => {
  const [plain, changing] = [sealedOf(), sealedOf({ rights: { write: ['src/'] } })];
  const sound = CHANNELS.lasting;
  const answers = [undefined, null, 0, 1, 'yes', {}, [], Promise.resolve(true)];
  const failsLater = async () => { throw new Error('lost'); };
  const faulty = [
    null, {}, 'x', ...answers.map((value) => ({ wasGiven: () => value, isCurrent: () => value })),
    { wasGiven: () => { throw new Error('x'); }, isCurrent: () => { throw new Error('x'); } }, { wasGiven: failsLater, isCurrent: failsLater },
  ];
  for (const lasting of faulty) {
    assert.equal(release(plain, [noticeFor(plain)], { channels: { lasting } }), 'notice_missing', JSON.stringify(lasting));
    assert.equal(release(changing, [noticeFor(changing), approvalOf(changing)], { channels: { lasting } }), 'approval_required', JSON.stringify(lasting));
  }
  // Each question decides on its own part alone.
  assert.equal(release(changing, [noticeFor(changing), approvalOf(changing)], { channels: { lasting: { ...sound, wasGiven: () => false } } }), 'approval_required');
  assert.equal(release(changing, [noticeFor(changing), approvalOf(changing)], { channels: { lasting: { ...sound, isCurrent: () => false } } }), 'notice_missing');
  // A promise that fails and that nobody listens to would end this program within one turn.
  await new Promise((resolve) => { setImmediate(resolve); });
});

test('a receipt neither helps nor hinders, and an approval is no notice', () => {
  const changing = sealedOf({ rights: { write: ['src/'] } });
  const receipt = { kind: 'receipt', form: changing.digest, action: 'run', at: NOW - 1500 };
  const [notice, approval] = [noticeFor(changing), approvalOf(changing)];
  assert.equal(release(changing, [receipt]), 'approval_required');
  assert.equal(release(changing, [receipt, notice]), 'approval_required');
  assert.notEqual(release(changing, [approval, receipt]), 'ok');
  for (const records of [[notice, approval], [notice, receipt, approval], [receipt, notice, approval], [notice, approval, receipt]]) assert.equal(release(changing, records), 'ok');
});

test('an approval holds as long as the installation says and for its own form', () => {
  const form = sealedOf({ rights: { commands: true } });
  const withApproval = (fields, moment) => release(form, [noticeFor(form, { at: 0 }), approvalOf(form, fields)], moment);
  assert.equal(withApproval({ at: NOW }), 'ok');
  assert.equal(withApproval({ at: NOW - 600_000 + 1 }), 'ok');
  assert.equal(withApproval({ at: NOW - 60_000 }, { approvalMs: 60_000 }), 'approval_required');
  assert.equal(withApproval({ at: NOW - 60_000 }, { approvalMs: undefined }), 'approval_required', 'without a lifetime nothing holds');
  for (const fields of [{ at: NOW - 600_000 }, { at: NOW + 1 }, { form: sealedOf({ rights: { commands: true }, task: { id: 'task-1', attempt: 2 } }).digest }]) assert.equal(withApproval(fields), 'approval_required', JSON.stringify(fields));
});

test('an approval counts only after a complete notice of the same action', () => {
  const form = sealedOf({ rights: { write: ['src/'] } });
  const notice = noticeFor(form);
  for (const action of ['run', 'version', 'import']) {
    const [own, approval] = [{ ...notice, action }, approvalOf(form, { action })];
    assert.equal(release(form, [own, approval], {}, action), 'ok', action);
    assert.equal(release(form, [own, approvalOf(form, { action: 'other' })], {}, action), 'approval_required', 'an approval opens only the action that it names');
    const blind = answer(form, [approval, own], {}, action);
    assert.deepEqual([blind.code, blind.reason], ['approval_required', 'No complete notice of this action came before the approval.'], action);
    const others = [
      [approval], [approval, own, own], [{ ...own, action: 'other' }, approval, own], [{ ...own, form: sealedOf().digest }, approval, own], [{ ...own, channel: 'unknown' }, approval, own],
      // The journal says one thing and the times another: both must say that the notice came first.
      [{ ...own, at: approval.at + 1 }, approval], [own, { ...approval, at: own.at - 1 }],
      // The first notice never reached the person, and the second came after the decision.
      [{ ...own, channel: 'unsure' }, approval, own],
    ];
    for (const records of others) assert.equal(release(form, records, {}, action), 'approval_required', `${action}: ${JSON.stringify(records.map(({ kind, at, action: name, channel }) => [kind, at, name, channel]))}`);
  }
  // The reason tells a missing approval from one that came too early.
  const approval = approvalOf(form);
  const reasonOf = (records) => answer(form, records).reason;
  for (const records of [[], [notice], [notice, approvalOf(form, { at: 0 })]]) assert.equal(reasonOf(records), 'A person must approve: write.', JSON.stringify(records.map(({ kind }) => kind)));
  for (const records of [[approval], [approval, notice]]) assert.equal(reasonOf(records), 'No complete notice of this action came before the approval.');
  assert.equal(release(form, [{ ...notice, channel: 'unsure', evidence: { shown: 1 } }, approval]), 'ok');
  assert.equal(release(form, [notice, { ...approval, at: notice.at }]), 'ok', 'a native prompt can show the notice and take the answer at one moment');
  assert.equal(release(form, [approval, notice, approval]), 'ok', 'a new approval after the notice counts');
});

test('whether an approved action needs a second notice at its start is the decision of the channel', () => {
  const form = sealedOf({ rights: { write: ['src/'] } });
  const early = noticeFor(form, { channel: 'brief', at: NOW - 5000 });
  const approval = approvalOf(form, { at: NOW - 4500 });
  assert.equal(release(form, [early, approval]), 'notice_missing', 'the brief notice is gone');
  assert.equal(release(form, [early, approval, noticeFor(form, { channel: 'brief', at: NOW - 100 })]), 'ok');
  // The person took five minutes. The approval counts, because the notice had come first.
  const slow = noticeFor(form, { channel: 'brief', at: NOW - 400_000 });
  assert.equal(release(form, [slow, approvalOf(form, { at: NOW - 100_000 }), noticeFor(form, { channel: 'brief', at: NOW })]), 'ok');
  assert.equal(release(form, [{ ...early, channel: 'lasting' }, approval]), 'ok');
});

test('for any records an action starts only after its own notice and, where one is needed, an approval in between', () => {
  forAll(6000, 361, (random) => {
    const needsApproval = random() < 0.7;
    const form = sealedOf(needsApproval ? { rights: { write: ['src/'] } } : {});
    const time = () => NOW - 3000 + Math.floor(random() * 3200);
    const records = Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(random, [
      noticeFor(form, { at: time(), channel: pick(random, ['lasting', 'brief', 'unsure', 'unknown']), action: pick(random, ['run', 'run', 'version']), evidence: { shown: random() < 0.5 ? 1 : 0 } }), approvalOf(form, { at: time(), action: pick(random, ['run', 'run', 'import']) }), { kind: 'receipt', form: form.digest, action: 'run', at: time() },
    ]));
    const trusted = records.flatMap((_, index) => (random() < 0.8 ? [index] : []));
    const wasShown = ({ kind, action, channel, at, evidence }, index, moment) => trusted.includes(index) && kind === 'notice' && action === 'run' && at <= moment && (['lasting', 'brief'].includes(channel) || (channel === 'unsure' && evidence.shown === 1));
    const isAnnounced = records.some((record, index) => wasShown(record, index, NOW) && (record.channel !== 'brief' || NOW - record.at <= 1000));
    const isApproved = records.some((approval, at) => trusted.includes(at) && approval.kind === 'approval' && approval.action === 'run' && approval.at <= NOW && records.some((record, index) => index < at && wasShown(record, index, approval.at)));
    const got = mayRelease(form, 'run', chainOf(records, trusted), momentOf()).ok;
    assert.equal(got, isAnnounced && (isApproved || !needsApproval), JSON.stringify({ needsApproval, trusted, records: records.map(({ kind, at, action, channel }) => [kind, at - NOW, action, channel]) }));
  });
});

test('nothing that a caller, a text or a record says chooses the channel or its rules', () => {
  const fields = ['notice', 'notices', 'channel', 'channels', 'noticePolicy', 'policy', 'approvalMs', 'host', 'surface'];
  for (const name of fields) {
    for (const value of ['lasting', { channel: 'lasting' }, true]) assert.equal(parseRequest(rawRequest({ [name]: value }), OPTIONS).code, 'invalid_request', name);
    assert.equal(parseRequest(rawRequest({ options: { [name]: 'lasting' } }), OPTIONS).code, 'unsupported_option', name);
    assert.equal(parseRequest(rawRequest({ labels: { [name]: 'lasting' } }), OPTIONS).code, 'invalid_request', name);
    assert.equal(parseRequest(rawRequest({ limits: { [name]: 0 } }), OPTIONS).code, 'invalid_request', name);
  }
  // Labels are for display alone: they change neither the sealed form nor what counts as a notice.
  const plain = sealedOf();
  const labelled = sealedOf({ labels: { client: 'claude-code', role: 'terminal' } });
  assert.equal(labelled.digest, plain.digest);
  assert.ok(!Object.keys(plain).some((name) => fields.includes(name)));
  const claim = noticeFor(plain, { channel: 'claimed', evidence: { messages: 1000, lead_ms: 0 } });
  assert.equal(release(plain, [claim]), 'notice_missing');
});

test('one action of a form starts once, another one needs its own notice, and a cancel ends everything', () => {
  const form = sealedOf();
  assert.equal(release(form, [noticeFor(form), startOf(form)]), 'already_released');
  assert.equal(release(form, [noticeFor(form), startOf(form, { action: 'version' })]), 'ok');
  assert.equal(release(form, [noticeFor(form), cancelOf(form)]), 'cancelled');
});

test('an attempt that started or was cancelled stays so when its request is sealed anew', () => {
  const [form, again] = [sealedOf(), sealedOf({ limits: { seconds: 10 } })];
  assert.notEqual(again.digest, form.digest);
  assert.equal(release(again, [startOf(form), noticeFor(again)]), 'already_released');
  assert.equal(release(again, [cancelOf(form), noticeFor(again)]), 'cancelled');
  const [nextAttempt, otherTask] = [sealedOf({ task: { id: 'task-1', attempt: 2 } }), sealedOf({ task: { id: 'task-2' } })];
  for (const other of [nextAttempt, otherTask]) assert.equal(release(other, [startOf(form), cancelOf(form), noticeFor(other)]), 'ok');
});

test('a changed form is refused, whichever field changed', () => {
  const form = sealedOf({ rights: { read: ['src/'] } });
  assert.equal(isIntact(form), true);
  for (const name of Object.keys(form)) {
    const changed = { ...form, [name]: name === 'needsApproval' ? ['write'] : 'other' };
    assert.equal(release(changed, [noticeFor(changed), approvalOf(changed)]), 'request_changed', name);
  }
  assert.equal(release({ ...form, extra: 1 }, [noticeFor(form)]), 'request_changed');
});

test('a missing, damaged, doubled or moved record never opens an action', () => {
  forAll(4000, 317, (random) => {
    const form = sealedOf(random() < 0.5 ? {} : { rights: { write: ['src/'] } });
    const pool = [
      noticeFor(form), approvalOf(form), noticeFor(form, { channel: 'brief' }), approvalOf(form, { at: NOW - 600_000 }),
      { kind: 'receipt', form: form.digest, action: 'run', at: NOW }, cancelOf(form), startOf(form),
    ];
    const { head, records } = chainOf(some(random, pool, 0.5));
    if (records.length === 0) return;
    const at = Math.floor(random() * records.length);
    const target = records[at];
    const replaced = (record) => records.map((old, index) => (index === at ? record : old));
    const field = pick(random, Object.keys(target));
    // WHY: the last four are well-formed, so only the head can show them.
    const broken = pick(random, [
      records.filter((_, index) => index !== at), [...records, target], records.length > 1 ? records.toReversed() : [], 'none', undefined,
      replaced(null), replaced({ ...target, [field]: undefined }), replaced({ ...target, [field]: 'Not valid' }), replaced({ ...target, extra: true }), replaced({ ...target, [field]: [target[field]] }),
      replaced({ ...target, form: 'a'.repeat(64) }), replaced({ ...target, at: NOW - 500 }), replaced(approvalOf(form, { at: NOW - 7 })), replaced(noticeFor(form, { evidence: { messages: 9 } })),
    ]);
    assert.equal(codeOf(mayRelease(form, 'run', { head, records: broken, trusted: new Set(records.keys()) }, momentOf())), 'state_integrity_unproven', JSON.stringify(broken));
  });
});

test('a record of a wrong kind or type is refused even when its head fits, so it cannot hide a cancel or a start', () => {
  const form = sealedOf();
  const notice = noticeFor(form);
  const wrong = [
    { ...cancelOf(form), kind: ['cancel'] }, { ...startOf(form), kind: ['release'] }, { ...cancelOf(form), kind: { toString: 1 } }, { ...cancelOf(form), kind: 'constructor' }, { ...cancelOf(form), kind: 'Cancel' }, { ...cancelOf(form), kind: null },
    { ...notice, at: -1 }, { ...notice, at: NOW - 3000.5 }, { ...notice, channel: ['lasting'] }, { ...notice, channel: 'Lasting' }, { ...notice, channel: undefined }, { ...notice, form: [form.digest] },
    ...[undefined, null, [], 'x', { a: -1 }, { a: 1.5 }, { a: '1' }, { a: { b: 1 } }, { 'not a name': 1 }, Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`n${index}`, 1]))].map((evidence) => ({ ...notice, evidence })), { ...startOf(form), attempt: 0 }, { ...cancelOf(form), task: 'task-1' }, { ...notice, action: ['run'] },
    approvalOf(form, { source: ['native_prompt'] }), approvalOf(form, { source: 'policy' }),
  ];
  for (const record of wrong) assert.equal(release(form, [notice, record]), 'state_integrity_unproven', JSON.stringify(record));
  for (const count of [0, 1, 8]) assert.equal(release(form, [{ ...notice, evidence: Object.fromEntries(Array.from({ length: count }, (_, index) => [`n${index}`, index])) }]), 'ok', `${count} facts`);
  const withHole = chainOf([notice, cancelOf(form)]);
  delete withHole.records[1];
  assert.equal(codeOf(mayRelease(form, 'run', withHole, momentOf())), 'state_integrity_unproven');
});

test('a verdict counts from its first to before its last moment, and only from an Ed25519 key of the installation', () => {
  const form = sealedOf();
  const { publicKey, verdictOn } = signer();
  const problem = (verdict, keys = [publicKey], now = NOW) => verdictProblem(form, verdict, keys, now)?.code ?? null;
  assert.equal(problem(verdictOn(form, { issuedAt: NOW })), null);
  assert.equal(problem(verdictOn(form, { expiresAt: NOW + 1 })), null);
  assert.equal(problem(verdictOn(form), ['no key', signer().publicKey, publicKey]), null);
  for (const fields of [{ issuedAt: NOW + 1 }, { expiresAt: NOW }, { issuedAt: undefined }, { issuedAt: null }, { expiresAt: 'later' }, { expiresAt: NOW + 0.5 }]) assert.equal(problem(verdictOn(form, fields)), 'precondition_expired', JSON.stringify(fields));
  for (const fields of [{ version: versionOf(form).scope }, { scope: versionOf(form).version }, { operation: undefined }, { target: null }]) assert.equal(problem(verdictOn(form, fields)), 'precondition_mismatch', JSON.stringify(fields));
  for (const result of ['PASSED', true, undefined, 'passed with findings']) assert.equal(problem(verdictOn(form, { result })), 'precondition_failed', String(result));
  for (const keys of [[], ['no key'], 'all', undefined]) assert.equal(problem(verdictOn(form), keys ?? 'none'), 'precondition_untrusted');
  for (const verdict of ['passed', {}, { payload: verdictOn(form).payload }, { ...verdictOn(form), signature: 'AAAA' }]) assert.equal(problem(verdict), 'precondition_untrusted', JSON.stringify(verdict).slice(0, 60));
  const endless = verdictOn(form, { expiresAt: null });
  assert.equal(problem({ ...endless, payload: { ...endless.payload, expiresAt: Infinity } }), 'precondition_untrusted');
  const fresh = verdictOn(form);
  const resumed = sealedOf(RESUMING, { predecessor: { rights: NO_RIGHTS, named: [] } });
  for (const other of [resumed, sealedOf({ options: { model: 'model-b' } }), sealedOf({ context: '' }), sealedOf({ outputSchema: { type: 'object' } })]) assert.equal(verdictProblem(other, fresh, [publicKey], NOW).code, 'precondition_mismatch');
  assert.equal(verdictProblem(sealedOf({ task: { id: 'task-1', attempt: 2 } }), fresh, [publicKey], NOW), null);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { payload } = verdictOn(form);
  const other = { payload, signature: sign(null, Buffer.from(canonicalJson(payload)), rsa.privateKey).toString('base64') };
  assert.equal(problem(other, [rsa.publicKey.export({ type: 'spki', format: 'pem' })]), 'precondition_untrusted');
});

test('ended work is a success only when each needed check passed exactly once', () => {
  const states = ['PASSED', 'FAILED', 'BLOCKED', 'INCONCLUSIVE', 'NOT_RUN'];
  for (const state of states) {
    const expected = { PASSED: 'succeeded', FAILED: 'failed' }[state] ?? 'unknown';
    assert.equal(settledState('succeeded', [{ id: 'a', state }], ['a']), expected, state);
    for (const ended of ['failed', 'cancelled']) assert.equal(settledState(ended, [{ id: 'a', state }], ['a']), ended);
  }
  assert.equal(settledState('succeeded', [], []), 'succeeded');
  assert.equal(settledState('succeeded', [{ id: 'a', state: 'PASSED' }, { id: 'a', state: 'PASSED' }], ['a']), 'unknown');
  for (const ended of ['done', '', undefined]) assert.equal(settledState(ended, [], []), 'unknown');
});

test('every code of a refusal comes with a remedy', () => {
  for (const [code, remedy] of Object.entries(REMEDIES)) assert.deepEqual(refuse(code, 'x'), { ok: false, code, reason: 'x', remedy });
});
