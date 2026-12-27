// SPDX-License-Identifier: Apache-2.0
/** @file Decides what one message of the Model Context Protocol asks for and which form its answer has, in the version without a handshake and in the earlier ones. */

/** The version in which each request describes itself. */
export const REQUEST_VERSION = '2026-07-28';

/** The earlier versions, which begin with `initialize`. The first one is offered to a client that asks for an unknown one. */
export const HANDSHAKE_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18']);

const VERSION_FIELD = 'io.modelcontextprotocol/protocolVersion';
const ABILITIES_FIELD = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_FIELD = 'io.modelcontextprotocol/serverInfo';

const CODES = Object.freeze({ unreadable: -32700, request: -32600, method: -32601, params: -32602, internal: -32603, version: -32022 });

// WHY: the operations of one version of the plugin never change, and an update starts a new server.
const CACHE = Object.freeze({ ttlMs: 3_600_000, cacheScope: 'public' });
const TOOLS_ONLY = Object.freeze({ tools: Object.freeze({}) });

/**
 * What a server tells about itself.
 *
 * @typedef {object} ServerFacts
 * @property {{name: string, title: string, version: string}} info - Its name and version.
 * @property {string} instructions - What a client should know before the first call.
 * @property {readonly object[]} tools - The operations as the protocol describes a tool.
 */

/**
 * What a message asks for.
 *
 * @typedef {{kind: 'nothing'} | {kind: 'cancel', id: unknown} | {kind: 'answer', message: object, opens?: boolean} | {kind: 'call', id: string | number, name: string, input: unknown, isSelfDescribed: boolean, progressToken: string | number | null}} Demand
 */

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = (value) => typeof value === 'string' || Number.isSafeInteger(value);

/**
 * Builds an error of the protocol.
 *
 * @param {string | number | null} id - The id of the request, or null when no request can be named.
 * @param {keyof typeof CODES} kind - What went wrong.
 * @param {string} message - The reason, without any text of the client.
 * @param {object} [data] - Further facts for the client.
 * @returns {object} The message.
 */
export const errorOf = (id, kind, message, data) => ({ jsonrpc: '2.0', ...(id === null ? {} : { id }), error: { code: CODES[kind], message, ...(data ? { data } : {}) } });

const answer = (message, more = {}) => ({ kind: 'answer', message, ...more });
const fault = (...parts) => answer(errorOf(...parts));

const resultOf = (id, content, isSelfDescribed, info) => ({
  jsonrpc: '2.0',
  id,
  result: isSelfDescribed ? { resultType: 'complete', ...content, _meta: { [SERVER_FIELD]: info } } : content,
});

/**
 * Builds the answer to a call.
 *
 * @param {{id: string | number, isSelfDescribed: boolean}} call - The call.
 * @param {{ok: boolean}} content - What the operation says. A refusal is an answer as well, marked as an error of the tool.
 * @param {ServerFacts} server - The server.
 * @returns {object} The message.
 */
export const answerTo = ({ id, isSelfDescribed }, content, { info }) =>
  resultOf(id, { content: [{ type: 'text', text: JSON.stringify(content) }], structuredContent: content, isError: !content.ok }, isSelfDescribed, info);

const handshake = (id, { protocolVersion }, { info, instructions }) => {
  if (typeof protocolVersion !== 'string') return fault(id, 'params', 'The client names no protocol version.');
  const version = HANDSHAKE_VERSIONS.includes(protocolVersion) ? protocolVersion : HANDSHAKE_VERSIONS[0];
  return answer(resultOf(id, { protocolVersion: version, capabilities: TOOLS_ONLY, serverInfo: info, instructions }, false), { opens: true });
};

const listing = (id, { cursor }, isSelfDescribed, { info, tools }) =>
  (cursor === undefined ? answer(resultOf(id, { tools, ...(isSelfDescribed ? CACHE : {}) }, isSelfDescribed, info)) : fault(id, 'params', 'The list has one page, so no cursor is known.'));

/**
 * Builds a message about a call that still runs.
 *
 * @param {string | number} progressToken - The token with which the client asked for such messages.
 * @param {number} progress - A number that grows with each message of the call.
 * @param {string} message - The text for the user of the client.
 * @returns {object} The message.
 */
export const progressOf = (progressToken, progress, message) => ({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress, message } });

const calling = (id, { name, arguments: input = {}, _meta }, isSelfDescribed, { tools }) => {
  if (!tools.some((tool) => tool.name === name)) return fault(id, 'params', 'This server has no tool of that name.');
  const token = _meta?.progressToken;
  return { kind: 'call', id, name, input, isSelfDescribed, progressToken: isId(token) ? token : null };
};

const COMMON = Object.freeze({ 'tools/list': listing, 'tools/call': calling });

const demandOf = (id, method, params, isSelfDescribed, server) =>
  (Object.hasOwn(COMMON, method) ? COMMON[method](id, params, isSelfDescribed, server) : fault(id, 'method', 'This server does not know the method.'));

const discovery = (id, { info, instructions }) => answer(resultOf(id, { supportedVersions: [REQUEST_VERSION], capabilities: TOOLS_ONLY, instructions, ...CACHE }, true, info));

const selfDescribed = (id, method, params, server) => {
  const { [VERSION_FIELD]: version, [ABILITIES_FIELD]: abilities } = params._meta;
  if (typeof version !== 'string') return fault(id, 'params', 'The protocol version of the request is no text.');
  if (version !== REQUEST_VERSION) return fault(id, 'version', 'Unsupported protocol version', { supported: [REQUEST_VERSION], requested: version });
  if (!isObject(abilities)) return fault(id, 'params', 'The request does not name the abilities of the client.');
  return method === 'server/discover' ? discovery(id, server) : demandOf(id, method, params, true, server);
};

const requested = ({ id, method, params = {} }, { isOpen, server }) => {
  if (!isObject(params)) return fault(id, 'params', 'The parameters are no object.');
  if (method === 'initialize') return handshake(id, params, server);
  if (isObject(params._meta) && Object.hasOwn(params._meta, VERSION_FIELD)) return selfDescribed(id, method, params, server);
  if (method === 'ping') return answer(resultOf(id, {}, false));
  return isOpen ? demandOf(id, method, params, false, server) : fault(id, 'params', 'A request names its protocol version, or the connection begins with initialize.');
};

/**
 * Finds out what a message asks for.
 *
 * @param {unknown} message - The message, as it was read.
 * @param {{isOpen: boolean, isRunning: (id: unknown) => boolean, server: ServerFacts}} connection - Whether the client opened the connection with `initialize`, which calls have no answer yet, and the server.
 * @returns {Demand} What to do. The answer to a message without a usable id names none.
 */
export const demandIn = (message, connection) => {
  if (!isObject(message)) return fault(null, 'request', 'A message is one JSON object.');
  const { id, method, params } = message;
  // The server asks the client nothing, so an answer of the client belongs to nothing.
  if (method === undefined && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return { kind: 'nothing' };
  if (id === undefined && typeof method === 'string') return method === 'notifications/cancelled' ? { kind: 'cancel', id: params?.requestId } : { kind: 'nothing' };
  if (id !== undefined && !isId(id)) return fault(null, 'request', 'The id of a request is a text or a whole number.');
  // WHY: an error with this id would look like the answer to the call that still runs.
  if (connection.isRunning(id)) return fault(null, 'request', 'The id of a request belongs to a call that still runs.');
  if (typeof method !== 'string') return fault(id ?? null, 'request', 'The message names no method.');
  return requested(message, connection);
};
