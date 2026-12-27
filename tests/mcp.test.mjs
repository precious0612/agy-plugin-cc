// SPDX-License-Identifier: Apache-2.0
/** @file Checks how the server reads and answers messages, in the version without a handshake and in the earlier ones, and that no client can make it hold more than a fixed amount. */

import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { test } from 'node:test';
import { MOST_BYTES, MOST_CALLS, serve } from '../plugins/agy/scripts/lib/mcp-connection.mjs';
import { demandIn } from '../plugins/agy/scripts/lib/mcp-rule.mjs';
import { TEXT_LIMIT, parseRequest } from '../plugins/agy/scripts/lib/request.mjs';
import { META, SERVER, asking, connected, opening, until } from './mcp-stage.mjs';

const demand = (message, { isOpen = false, running = [] } = {}) => demandIn(message, { isOpen, isRunning: (id) => running.includes(id), server: SERVER });
const codeOf = (message, state) => demand(message, state).message?.error?.code;
const INFO = { 'io.modelcontextprotocol/serverInfo': SERVER.info };
const plain = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

test('a request that describes itself is served without a handshake, and every answer carries what its version demands', () => {
  assert.deepEqual(demand(asking('d', 'server/discover')).message, { jsonrpc: '2.0', id: 'd', result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, instructions: 'i', ttlMs: 3_600_000, cacheScope: 'public', _meta: INFO } });
  assert.deepEqual(demand(asking(7, 'tools/list')).message.result, { resultType: 'complete', tools: SERVER.tools, ttlMs: 3_600_000, cacheScope: 'public', _meta: INFO });
  assert.deepEqual(demand(asking(8, 'tools/call', { name: 'two', arguments: { a: 1 } })), { kind: 'call', id: 8, name: 'two', input: { a: 1 }, isSelfDescribed: true, progressToken: null });
  const tokenOf = (progressToken) => demand(plain(8, 'tools/call', { name: 'two', _meta: { ...META, progressToken } })).progressToken;
  assert.deepEqual(['t', '', 0, 7, 1.5, null, {}, [1]].map(tokenOf), ['t', '', 0, 7, null, null, null, null]);
  assert.deepEqual(demand(asking(8, 'tools/call', { name: 'one' })).input, {});
  // The connection of an earlier version changes nothing for such a request.
  assert.equal(demand(asking(9, 'tools/list'), { isOpen: true }).message.result.resultType, 'complete');
});

test('a request with a wrong description of itself is refused with the code of the protocol', () => {
  const withMeta = (_meta) => plain(1, 'tools/list', { _meta });
  assert.deepEqual(demand(withMeta({ ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' })).message.error, { code: -32022, message: 'Unsupported protocol version', data: { supported: ['2026-07-28'], requested: '1900-01-01' } });
  assert.equal(codeOf(withMeta({ ...META, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' })), -32022, 'an earlier version works only after a handshake');
  for (const wrong of [{ ...META, 'io.modelcontextprotocol/protocolVersion': 5 }, { ...META, 'io.modelcontextprotocol/clientCapabilities': [] }, { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }, {}, null, 'x']) {
    assert.equal(codeOf(withMeta(wrong)), -32602, JSON.stringify(wrong));
  }
  assert.equal(codeOf(asking(1, 'ping')), -32601, 'this version has no ping');
  assert.equal(codeOf(asking(1, 'resources/list')), -32601);
  assert.equal(codeOf(asking(1, 'toString')), -32601);
  assert.equal(codeOf(asking(1, 'tools/call', { name: 'three' })), -32602);
  assert.equal(codeOf(asking(1, 'tools/call')), -32602);
  assert.equal(codeOf(asking(1, 'tools/list', { cursor: 'x' })), -32602);
});

test('a client that begins with a handshake gets a version that both know, and nothing before it', () => {
  for (const [asked, given] of [['2025-11-25', '2025-11-25'], ['2025-06-18', '2025-06-18'], ['2024-11-05', '2025-11-25'], ['2099-01-01', '2025-11-25']]) {
    const answer = demand(opening('i', asked));
    assert.deepEqual([answer.opens, answer.message.result], [true, { protocolVersion: given, capabilities: { tools: {} }, serverInfo: SERVER.info, instructions: 'i' }]);
  }
  assert.equal(codeOf(plain(1, 'initialize', {})), -32602);
  for (const method of ['tools/list', 'tools/call', 'server/discover']) assert.equal(codeOf(plain(1, method, { name: 'one' })), -32602, `${method} before the handshake`);
  assert.deepEqual(demand(plain(1, 'ping')).message.result, {});
  assert.deepEqual(demand(plain(1, 'tools/list'), { isOpen: true }).message.result, { tools: SERVER.tools });
  assert.equal(demand(plain(1, 'tools/call', { name: 'one' }), { isOpen: true }).isSelfDescribed, false);
  assert.equal(codeOf(plain(1, 'server/discover'), { isOpen: true }), -32601);
});

test('what is no request gets no answer, or an error that no waiting call can take for its own', () => {
  for (const quiet of [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'x' }, { jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 1, error: {} }]) assert.deepEqual(demand(quiet), { kind: 'nothing' });
  assert.deepEqual(demand({ method: 'notifications/cancelled', params: { requestId: 4 } }), { kind: 'cancel', id: 4 });
  assert.deepEqual(demand({ method: 'notifications/cancelled' }), { kind: 'cancel', id: undefined });
  const nameless = [null, 5, 'x', [], [asking(1, 'tools/list')], asking(null, 'tools/list'), asking(1.5, 'tools/list'), asking({}, 'tools/list'), {}, { id: {}, method: 5 }];
  for (const message of nameless) assert.deepEqual([demand(message).message.error.code, 'id' in demand(message).message], [-32600, false], JSON.stringify(message));
  assert.deepEqual([demand({ id: 3, method: 5 }).message.id, codeOf({ id: 3 })], [3, -32600]);
  for (const message of [asking(3, 'tools/list'), { id: 3, method: 5 }, { id: 3 }]) assert.deepEqual([codeOf(message, { running: [3] }), 'id' in demand(message, { running: [3] }).message], [-32600, false], JSON.stringify(message));
  assert.equal(codeOf({ id: 3, method: 'tools/list', params: [] }), -32602);
});

test('calls run side by side, a refusal is an answer, and a failure inside the server shows no detail', async () => {
  const waiting = Promise.withResolvers();
  const client = connected(async (name, input) => {
    if (input.wait) await waiting.promise;
    if (input.fail) throw Object.assign(new Error('/home/somebody/secret'), { code: 'EIO' });
    // An answer that cannot be written as JSON is a fault of the operation too.
    return input.odd ? { ok: true, count: 1n } : { ok: !input.refuse, name };
  });
  client.say(asking('odd', 'tools/call', { name: 'one', arguments: { odd: true } }),asking('slow', 'tools/call', { name: 'one', arguments: { wait: true } }), asking('no', 'tools/call', { name: 'two', arguments: { refuse: true } }), asking('bad', 'tools/call', { name: 'two', arguments: { fail: true } }), opening('o'), plain('old', 'tools/call', { name: 'one' }));
  await until(() => client.answers().length >= 5);
  waiting.resolve();
  const answers = Object.fromEntries((await client.finish()).map((answer) => [answer.id, answer]));
  assert.deepEqual(answers.no.result, { resultType: 'complete', content: [{ type: 'text', text: '{"ok":false,"name":"two"}' }], structuredContent: { ok: false, name: 'two' }, isError: true, _meta: INFO });
  assert.deepEqual(answers.old.result, { content: [{ type: 'text', text: '{"ok":true,"name":"one"}' }], structuredContent: { ok: true, name: 'one' }, isError: false });
  assert.equal(answers.slow.result.isError, false);
  assert.deepEqual([answers.bad.error.code, answers.odd.error.code], [-32603, -32603]);
  assert.ok(!JSON.stringify([answers.bad, client.reports]).includes('secret'));
  assert.deepEqual(client.reports.toSorted(), ['The operation one failed (TypeError).', 'The operation two failed (EIO).']);
});

test('a cancelled call is told to stop and gets no answer, and its id is free only when it has ended', async () => {
  const stops = [];
  const client = connected((name, input, { signal }) => new Promise((done) => {
    if (input.quick) return done({ ok: true });
    return signal.addEventListener('abort', () => { stops.push(name); setImmediate(() => done({ ok: true, late: true })); });
  }));
  const cancel = (requestId) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
  client.say(asking(1, 'tools/call', { name: 'one' }), cancel(1), asking(1, 'tools/call', { name: 'two', arguments: { quick: true } }), cancel(1), cancel(99), cancel(undefined));
  await until(() => stops.length > 0);
  await turn();
  await turn();
  client.say(asking(1, 'tools/call', { name: 'two', arguments: { quick: true } }));
  await until(() => client.answers().length >= 2);
  const answers = await client.finish();
  assert.deepEqual([stops, answers.map(({ id, error }) => [id, error?.code])], [['one'], [[undefined, -32600], [1, undefined]]]);
});

test('a call can send messages for the user while it runs, only when the client asked for them, and none after its end', async () => {
  const [said, sayers] = [[], {}];
  const client = connected(async (name, input, { say }) => {
    sayers[input.as] = say;
    if (say === null) return { ok: true, isSilent: true };
    for (const text of ['one', 'two']) said.push(await say(text));
    if (input.waits) await new Promise(() => {});
    return { ok: true };
  });
  const withToken = (id, progressToken, args) => plain(id, 'tools/call', { name: 'one', arguments: args, _meta: { ...META, progressToken } });
  client.say(withToken(1, 'token-1', { as: 'first' }), asking(2, 'tools/call', { name: 'one', arguments: { as: 'silent' } }), withToken(3, 7, { as: 'given up', waits: true }));
  await until(() => said.length === 4 && client.answers().some(({ id }) => id === 1));
  client.say({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
  await turn();
  await turn();
  assert.deepEqual([said, await sayers.first('late'), await sayers['given up']('late'), sayers.silent], [[true, true, true, true], false, false, null]);
  const messages = client.answers().filter(({ method }) => method === 'notifications/progress').map(({ params }) => params);
  assert.deepEqual(messages.filter(({ progressToken }) => progressToken === 'token-1'), [{ progressToken: 'token-1', progress: 1, message: 'one' }, { progressToken: 'token-1', progress: 2, message: 'two' }]);
  assert.deepEqual(messages.filter(({ progressToken }) => progressToken === 7).map(({ progress }) => progress), [1, 2]);
  const answers = client.answers();
  assert.ok(answers.findIndex(({ id }) => id === 1) > answers.findLastIndex(({ params }) => params?.progressToken === 'token-1'), 'the answer comes after the last message');
});

test('a message to a client that is gone did not go out', async () => {
  const sent = Promise.withResolvers();
  const client = connected(async (name, input, { say }) => {
    client.output.destroy();
    sent.resolve(await Promise.all([say('notice'), say('the same notice again')]));
    return { ok: true };
  });
  client.say(plain(1, 'tools/call', { name: 'one', _meta: { ...META, progressToken: 1 } }));
  assert.deepEqual(await sent.promise, [false, false]);
  await client.end;
});

test('a message that the client never took before it left did not go out either', { timeout: 10_000 }, async () => {
  const [input, sent, reached] = [new PassThrough(), Promise.withResolvers(), Promise.withResolvers()];
  // This client is there, but takes nothing.
  const output = new Writable({ write: () => reached.resolve() });
  const end = serve({ input, output, server: SERVER, call: async (name, given, { say }) => { sent.resolve(await say('notice')); return { ok: true }; }, report: () => {} });
  input.write(`${JSON.stringify(asking(1, 'tools/call', { name: 'one' })).replace('"_meta":{', '"_meta":{"progressToken":1,')}\n`);
  await reached.promise;
  output.destroy();
  assert.equal(await sent.promise, false);
  await end;
});

test('the end of the input stops all calls, and a message that was not finished is not carried out', async () => {
  const seen = [];
  const client = connected((name, input, { signal }) => new Promise((done) => {
    seen.push(name);
    signal.addEventListener('abort', () => done({ ok: true }));
  }));
  client.say(asking(1, 'tools/call', { name: 'one' }));
  client.input.write(JSON.stringify(asking(2, 'tools/call', { name: 'two' })));
  assert.deepEqual([await client.finish(), seen, client.reports], [[], ['one'], []]);
});

test('a client that says nothing about itself gets nothing before its handshake', async () => {
  const client = connected();
  client.say(plain(1, 'tools/list'), opening(2), plain(3, 'tools/list'));
  assert.deepEqual((await client.finish()).map(({ id, error }) => [id, error?.code]), [[1, -32602], [2, undefined], [3, undefined]]);
});

test('only so many calls run at the same time, and one more is refused without a start', async () => {
  const waiting = Promise.withResolvers();
  let started = 0;
  const client = connected(async () => { started += 1; await waiting.promise; return { ok: true }; });
  client.say(...Array.from({ length: MOST_CALLS + 1 }, (_, index) => asking(index, 'tools/call', { name: 'one' })));
  await until(() => client.answers().length > 0);
  assert.deepEqual([started, client.answers().map(({ id, error }) => [id, error.code])], [MOST_CALLS, [[MOST_CALLS, -32603]]]);
  waiting.resolve();
  assert.equal((await client.finish()).length, MOST_CALLS + 1);
});

test('no message holds a character at which a reader of lines could cut it, and its text stays the same', async () => {
  const text = 'a\u2028b\u2029c\\u2028\r\n\u0085';
  const client = connected(async () => ({ ok: true, text }));
  const written = [];
  client.output.on('data', (chunk) => written.push(chunk));
  client.say(asking(1, 'tools/call', { name: 'one' }));
  const [{ result }] = await client.finish();
  assert.equal(result.structuredContent.text, text);
  assert.doesNotMatch(Buffer.concat(written).toString('utf8'), /[\u2028\u2029\r]/);
});

test('messages may arrive in any pieces, and what is no text or no JSON does not disturb the next one', async () => {
  const client = connected();
  const bytes = Buffer.from(`${JSON.stringify(asking('é😀', 'tools/call', { name: 'one', arguments: { text: 'ü\r\n' } }))}\r\n`);
  for (const byte of bytes) client.input.write(Buffer.from([byte]));
  client.input.write(Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from('\n  \n{"half":\n\ufeff{}\n')]));
  // A text with a damaged letter is refused as a whole and never changed in silence.
  client.input.write(Buffer.from(`${JSON.stringify(asking('damaged', 'tools/call', { name: 'one', arguments: { text: 'ü' } }))}\n`, 'latin1'));
  // Longer than the space that is there at first, so the earlier pieces must survive that it grows.
  const long = Array.from({ length: 40_000 }, (_, index) => index).join(' ');
  const large = Buffer.from(`${JSON.stringify(asking('large', 'tools/call', { name: 'one', arguments: { text: long } }))}\n`);
  for (let from = 0; from < large.length; from += 50_000) client.input.write(large.subarray(from, from + 50_000));
  client.say(asking('last', 'tools/list'));
  const answers = await client.finish();
  assert.deepEqual(answers.map(({ id, error }) => [id, error?.code]).filter(([id]) => id === undefined), Array(4).fill([undefined, -32700]));
  assert.deepEqual(answers.find(({ id }) => id === 'é😀').result.structuredContent.input, { text: 'ü\r\n' });
  assert.ok(answers.find(({ id }) => id === 'large').result.structuredContent.input.text === long);
  assert.ok(answers.some(({ id }) => id === 'last'));
});

test('a message of the largest size is read, a longer one is skipped without being kept, and the largest request fits', async () => {
  const client = connected(async (name, { text }) => ({ ok: true, length: text.length }));
  const sized = (id, bytes) => {
    const empty = JSON.stringify(asking(id, 'tools/call', { name: 'one', arguments: { text: '' } }));
    return `${JSON.stringify(asking(id, 'tools/call', { name: 'one', arguments: { text: 'x'.repeat(bytes - empty.length) } }))}\n`;
  };
  client.input.write(sized('a', MOST_BYTES) + sized('b', MOST_BYTES + 1) + sized('c', 300));
  const answers = await client.finish();
  assert.deepEqual(answers.map(({ id, error }) => [id, error?.code]).sort(), [['a', undefined], ['c', undefined], [undefined, -32600]].sort());
  // A control character takes one byte in the text and six in JSON. The first letter keeps the text from being empty.
  const text = `x${'\u0001'.repeat(TEXT_LIMIT - 1)}`;
  const paths = (letter) => Array.from({ length: 200 }, (_, index) => `${letter}${String(index).padStart(3, '0')}/${'é'.repeat(1000)}`);
  const request = { protocol: 1, task: { id: 't' }, text, context: text, rights: { read: paths('r'), write: paths('w') } };
  const largest = Buffer.byteLength(JSON.stringify(asking('i'.repeat(100), 'tools/call', { name: 'check', arguments: { request } })));
  assert.deepEqual([parseRequest(request, {}).ok, largest > MOST_BYTES / 2, largest < MOST_BYTES], [true, true, true], `${largest}`);
});

test('nothing more is read while the client does not take the answers', async () => {
  const input = new PassThrough();
  const written = [];
  let go;
  // This client takes one answer and then waits.
  const output = new Writable({ highWaterMark: 1, write: (chunk, _, done) => { written.push(String(chunk)); go = done; } });
  let calls = 0;
  const end = serve({ input, output, server: SERVER, call: async () => { calls += 1; return { ok: true }; }, report: () => {} });
  const line = `${JSON.stringify(asking('x', 'tools/list'))}\n`;
  let sent = 0;
  while (sent < 5000 && input.write(line)) sent += 1;
  for (let count = 0; count < 50; count += 1) await turn();
  assert.deepEqual([written.length, calls], [1, 0]);
  assert.ok(input.readableLength + input.writableLength > 0, 'the rest waits on the side of the client');
  input.end();
  await until(() => {
    go();
    return written.length > sent;
  });
  go();
  await end;
  assert.equal(written.length, sent + 1);
});

test('a client that closes its side ends the server, and an input that breaks off is named', async () => {
  const stopped = [];
  const client = connected((name, input, { signal }) => new Promise((done) => signal.addEventListener('abort', () => { stopped.push(name); done({ ok: true }); })));
  client.say(asking(1, 'tools/call', { name: 'one' }));
  await turn();
  client.output.destroy(Object.assign(new Error('gone'), { code: 'EPIPE' }));
  await client.end;
  assert.deepEqual([stopped, client.reports], [['one'], []]);
  const broken = connected();
  broken.input.destroy(Object.assign(new Error('/private/place'), { code: 'EIO' }));
  await broken.end;
  assert.deepEqual(broken.reports, ['The input broke off (EIO).']);
});
