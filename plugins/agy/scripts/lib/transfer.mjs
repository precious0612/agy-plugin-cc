// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Runs the steps of a session transfer, from the transcript source check to the launch of the seed job. */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { readPromptTemplate } from './assets.mjs';
import { version as disclosureVersion } from './disclosure.mjs';
import { collectFacts } from './git.mjs';
import { gapReport, newerTurns, render, select } from './handoff.mjs';
import { COMPANION_ENTRY } from './handlers/cli-contract.mjs';
import { launch } from './launch.mjs';
import { renderPrompt } from './prompts.mjs';
import { handoffSummaryOf } from './render-transfer.mjs';
import { DEFAULT_LIMITS, loadDisclosureCounts } from './review-target.mjs';
import { SCHEMA_VERSION, readChecked } from './state.mjs';
import { prune } from './state-prune.mjs';
import { readStartRecords } from './state-sessions.mjs';
import {
  TRANSFER_ID,
  consentExists,
  createConsent,
  ledgerKey,
  newestLedgerRecord,
  pendingPaths,
  readPending,
  removePending,
  writePending,
} from './state-transfers.mjs';
import { finish, initialState, readLine } from './transcript.mjs';

/**
 * The type of a transfer command error.
 *
 * @typedef {'transcript_missing' | 'source_rejected' | 'transfer_unknown' | 'transfer_expired' | 'transfer_used' | 'transfer_changed'} TransferErrorType
 */

/**
 * The functions of other modules that a transfer call uses. Each defaults to the module that owns it; a test replaces the ones it isolates.
 *
 * @typedef {object} TransferPorts
 * @property {typeof import('./state-sessions.mjs').readStartRecords} readStartRecords - Reads the start records of a session, newest first.
 * @property {typeof import('./state.mjs').readChecked} readChecked - Reads one record under the reader checks.
 * @property {typeof import('./state-prune.mjs').prune} prune - Prunes the records of a workspace.
 * @property {typeof import('./launch.mjs').launch} launch - Launches one job.
 * @property {(workspaceRoot: string, env: Record<string, string | undefined>) => Promise<import('./state-transfers.mjs').LoadDisclosure | null>} loadDisclosure - Counts the repository customizations by name, or gives null when the counts are unavailable.
 */

/**
 * The facts of one transfer call that every step reads.
 *
 * @typedef {object} TransferCall
 * @property {string} stateRoot - The opened and probed state root.
 * @property {string | null} sessionId - The calling Claude session.
 * @property {{root: string, key: string}} workspace - The canonical workspace root and its key.
 * @property {string} cwd - The working folder of the call, which a relative `--source` and the derived path start from.
 * @property {Record<string, string | undefined>} env - The environment of the call.
 * @property {number} nowMs - The time of the call in epoch milliseconds.
 * @property {Partial<TransferPorts>} [ports] - Replacements of the default ports.
 */

/**
 * The transcript that a transfer reads, or the reason it reads none.
 *
 * @typedef {{ok: true, origin: 'argument' | 'start-record' | 'derived', path: string, realPath: string, sourceSessionId: string} | {ok: false, error: import('./handlers/cli-contract.mjs').CommandError}} SourceResolution
 */

/**
 * The end of a preview: the pending files, the reuse output of a ledger record, or a command error.
 *
 * @typedef {{form: 'preview', record: import('./state-transfers.mjs').PendingRecord, handoffPath: string} | {form: 'reuse', reuse: import('./render-transfer.mjs').TransferReuse} | {form: 'error', error: import('./handlers/cli-contract.mjs').CommandError}} PreviewOutcome
 */

/**
 * The end of a confirm: the launched seed job, the reuse output of a newer ledger record, or a command error.
 *
 * @typedef {{form: 'launched', jobId: string, jobDir: string} | {form: 'reuse', reuse: import('./render-transfer.mjs').TransferReuse} | {form: 'error', error: import('./handlers/cli-contract.mjs').CommandError}} ConfirmOutcome
 */

/**
 * The end of a discard: the removed pending files, or a command error.
 *
 * @typedef {{form: 'discarded', removed: string[]} | {form: 'error', error: import('./handlers/cli-contract.mjs').CommandError}} DiscardOutcome
 */

const KIB = 1024;
/** The cap of one kept message and the handoff budget of rendered text. */
const LIMITS = Object.freeze({ messageBytes: 16 * KIB, budgetBytes: 256 * KIB });
const PENDING_LIFETIME_MS = 30 * 60 * 1000;
// WHY: Claude Code hashes longer encoded project names in an undocumented form, so the derived path skips them.
const MAX_ENCODED_NAME = 200;
const UUID_STEM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// WHY: a slow listing in a large repository leaves the counts unavailable instead of stalling the preview.
const LISTING_BOUND_MS = 2000;

/**
 * Counts the repository customizations that the seed loads, by name, from the hardened git file list of the workspace root.
 *
 * The counting rule is the one of the review load disclosure, so a review and a transfer of one
 * repository name the same counts.
 *
 * @param {string} workspaceRoot - The canonical workspace root.
 * @param {Record<string, string | undefined>} env - The environment of the call, which the hardened git context reads.
 * @returns {Promise<import('./state-transfers.mjs').LoadDisclosure | null>} The counts, or null when the folder is no repository, a git call fails or the listing outlasts its bound.
 */
const countCustomizations = async (workspaceRoot, env) => {
  try {
    const facts = await collectFacts(workspaceRoot, { kind: 'working-tree' }, DEFAULT_LIMITS, { env, listingTimeoutMs: LISTING_BOUND_MS });
    return facts.fileListComplete ? loadDisclosureCounts(facts.fileList) : null;
  } catch {
    // WHY: a failed listing makes the counts unavailable, and the preview names them so; it never blocks the transfer.
    return null;
  }
};

const DEFAULT_PORTS = Object.freeze({
  readStartRecords,
  readChecked,
  prune,
  launch,
  loadDisclosure: countCustomizations,
});

const portsOf = (call) => ({ ...DEFAULT_PORTS, ...call.ports });

const commandError = (type, message) => ({ type, message });
const failure = (type, message) => ({ form: 'error', error: commandError(type, message) });

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const UNKNOWN_TRANSFER = 'No pending transfer of this session has this id in this workspace. Run /agy:transfer for a new preview.';
const CONFIRMED_DISCARD = 'This transfer was confirmed, so its seed job sends or has sent the handoff to agy, and a discard cannot keep it local. Run /agy:status to follow the seed job, or /agy:cancel to stop it.';

/**
 * Names the Claude Code configuration folder that holds the data folder of the state root: `<config>/plugins/data/<id>/state`.
 *
 * @param {string} stateRoot - The opened state root.
 * @returns {string | null} The configuration folder, or null when the state root lies elsewhere.
 */
const configFolderOf = (stateRoot) => {
  const dataFolder = dirname(stateRoot);
  const dataParent = dirname(dataFolder);
  const pluginsFolder = dirname(dataParent);
  return basename(dataParent) === 'data' && basename(pluginsFolder) === 'plugins' ? dirname(pluginsFolder) : null;
};

const expandHome = (cwd, value) => {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(cwd, value);
};

const insideFolder = (folder, path) => {
  const rel = relative(folder, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const realOrNull = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/**
 * Encodes the working folder as Claude Code names its project folder: every character that is not a letter or a digit becomes `-`.
 *
 * @param {string} cwd - The absolute working folder.
 * @returns {string} The encoded name.
 */
const encodedProject = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');

const MISSING_MESSAGES = Object.freeze({
  hooks: 'Hooks did not run in this session, so no transcript path was recorded, and the derived path holds no file. Pass --source <path of the session transcript>.',
  recorded:
    'The recorded transcript of this session is gone. CLAUDE_CODE_SKIP_PROMPT_HISTORY, --no-session-persistence, a purge and the cleanup after 30 days remove transcripts.',
  source: 'The --source file does not exist.',
});

/**
 * Picks the candidate path of the transcript in the order of the sources.
 *
 * @param {TransferCall} call - The facts of the call.
 * @param {string | null} source - The `--source` value.
 * @param {string} configFolder - The configuration folder.
 * @returns {{origin: 'argument' | 'start-record' | 'derived', path: string, missing: string} | null} The candidate, or null when no source applies.
 */
const candidateOf = (call, source, configFolder) => {
  if (source !== null) return { origin: 'argument', path: expandHome(call.cwd, source), missing: MISSING_MESSAGES.source };
  const records = call.sessionId ? portsOf(call).readStartRecords(call.stateRoot, call.sessionId) : [];
  const recorded = records.find((record) => typeof record.transcriptPath === 'string' && record.transcriptPath.length > 0);
  if (recorded) return { origin: 'start-record', path: recorded.transcriptPath, missing: MISSING_MESSAGES.recorded };
  const encoded = encodedProject(call.cwd);
  if (!call.sessionId || encoded.length > MAX_ENCODED_NAME) return null;
  return { origin: 'derived', path: join(configFolder, 'projects', encoded, `${call.sessionId}.jsonl`), missing: MISSING_MESSAGES.hooks };
};

const sourceSessionIdOf = (realPath) => {
  const stem = basename(realPath, '.jsonl');
  return UUID_STEM.test(stem) ? stem.toLowerCase() : sha256(realPath);
};

/**
 * Resolves the transcript of the calling session and checks it before any open.
 *
 * The order is `--source`, then transcript_path of the newest start record of the session that
 * holds one, then the path that Claude Code derives from the configuration folder, the cwd and the
 * session id. Every source must end in `.jsonl` and have its real path inside `projects/` of the
 * configuration folder that holds the data folder, so the command cannot send an arbitrary file.
 *
 * @param {TransferCall} call - The facts of the call.
 * @param {string | null} source - The `--source` value, or null.
 * @returns {SourceResolution} The checked transcript, or `transcript_missing` or `source_rejected`.
 */
export const resolveSource = (call, source) => {
  const configFolder = configFolderOf(call.stateRoot);
  if (!configFolder) {
    return { ok: false, error: commandError('source_rejected', 'The plugin data folder does not lie in a Claude Code configuration folder, so its projects folder is unknown.') };
  }
  const candidate = candidateOf(call, source, configFolder);
  if (!candidate) return { ok: false, error: commandError('transcript_missing', MISSING_MESSAGES.hooks) };
  if (extname(candidate.path) !== '.jsonl') return { ok: false, error: commandError('source_rejected', 'The transcript source must be a .jsonl file.') };
  const realPath = realOrNull(candidate.path);
  if (!realPath) return { ok: false, error: commandError('transcript_missing', candidate.missing) };
  const projects = realOrNull(join(configFolder, 'projects'));
  if (!projects || !insideFolder(projects, realPath) || extname(realPath) !== '.jsonl') {
    return { ok: false, error: commandError('source_rejected', 'The transcript source must be a .jsonl file inside the projects folder of the Claude Code configuration folder.') };
  }
  if (!lstatSync(realPath).isFile()) return { ok: false, error: commandError('source_rejected', 'The transcript source must be a regular file.') };
  return { ok: true, origin: candidate.origin, path: candidate.path, realPath, sourceSessionId: sourceSessionIdOf(realPath) };
};

// WHY: the line splitter ends a line at a carriage return as well as at a line feed.
const LINE_BREAK_BYTES = Object.freeze([0x0a, 0x0d]);

/**
 * Reads whether the byte range of a transcript ends with a line break, so its last line is complete.
 *
 * @param {number} fd - The open transcript.
 * @param {number} size - The size that the open found, at least 1.
 * @returns {boolean} True when the last byte of the range is a line break.
 */
const endsWithLineBreak = (fd, size) => {
  const last = Buffer.alloc(1);
  return readSync(fd, last, 0, 1, size - 1) === 1 && LINE_BREAK_BYTES.includes(last[0]);
};

/**
 * Opens a checked transcript without following a link and streams its lines through the reader.
 *
 * The read stops at the size that the open found, so a transcript that grows during the read
 * yields one consistent prefix. The reader holds at most the budget plus one record. The last
 * byte of the range tells the reader whether the last line is complete, so a complete line that
 * fails to parse counts as unreadable and only a partial one as write lag.
 *
 * @param {string} realPath - The checked real path.
 * @param {string | null} homePrefix - The home-folder prefix that the mask shows as `~`.
 * @returns {Promise<{reading: import('./transcript.mjs').TranscriptReading, bytes: number}>} The reading and the byte length read.
 */
const readTranscript = async (realPath, homePrefix) => {
  // SAFETY: O_NOFOLLOW refuses a link that replaced the checked file after the real-path check; Windows lacks the flag.
  const fd = openSync(realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const stat = fstatSync(fd);
  if (!stat.isFile()) {
    closeSync(fd);
    throw new Error('The transcript source is not a regular file.');
  }
  const options = { homePrefix, ...LIMITS };
  if (stat.size === 0) {
    closeSync(fd);
    return { reading: finish(initialState(options)), bytes: 0 };
  }
  const lastLineComplete = endsWithLineBreak(fd, stat.size);
  const lines = createInterface({ input: createReadStream('', { fd, start: 0, end: stat.size - 1 }), crlfDelay: Infinity });
  let state = initialState(options);
  for await (const line of lines) state = readLine(state, line, sha256(line));
  return { reading: finish(state, { lastLineComplete }), bytes: stat.size };
};

const countsOf = (reading, selection, handoffBytes) => ({
  keptTurns: selection.turns.length,
  totalTurns: reading.counts.total,
  droppedByBudget: reading.counts.total - selection.turns.length,
  handoffBytes,
  payloadBytes: selection.bytes,
  truncatedTurns: selection.truncated,
  redactions: selection.redactions,
  recordTypes: reading.counts.recordTypes,
  blockTypes: reading.counts.blockTypes,
  flagged: reading.counts.flagged,
  unreadableLines: reading.counts.unreadable,
  lag: reading.counts.lag,
  endMarkerFound: reading.endMarkerFound,
  gapReport: gapReport(reading, selection),
});

/**
 * Renders the whole seed prompt: the template with the gap report and the quoted handoff block.
 *
 * @param {string[]} gaps - The gap report lines.
 * @param {string} block - The handoff block with its nonce markers.
 * @returns {string} The prompt; its first character is template text.
 */
const seedPrompt = (gaps, block) =>
  renderPrompt(readPromptTemplate('transfer-seed'), { GAP_REPORT: gaps.map((line) => `${line}\n`).join(''), HANDOFF: block });

const homePrefixOf = (env) => env.HOME ?? env.USERPROFILE ?? null;

/**
 * Runs the preview: reads the transcript as a stream, writes the pending files and reports what a confirm would send.
 *
 * A ledger record of the key ends the preview with the reuse output, unless `--fresh` asks for a
 * new conversation. The preview output holds counts and the path of the pending handoff file and
 * never transcript text, so nothing of the handoff reaches Claude's context before the confirm.
 *
 * @param {TransferCall} call - The facts of the call.
 * @param {{source: string | null, fresh: boolean}} args - The parsed transfer arguments.
 * @returns {Promise<PreviewOutcome>} The preview, the reuse output or the command error.
 */
export const preview = async (call, args) => {
  if (!call.sessionId) return failure('usage_error', 'A transfer needs the id of the calling Claude session.');
  const resolved = resolveSource(call, args.source);
  if (!resolved.ok) return { form: 'error', error: resolved.error };
  const read = await readTranscript(resolved.realPath, homePrefixOf(call.env)).catch((error) => ({ error }));
  if (read.error) return failure('source_rejected', `The transcript source cannot be read as a regular file (${read.error.code ?? read.error.message}).`);
  const { reading, bytes } = read;
  if (reading.turns.length === 0) return failure('transcript_missing', 'The session transcript holds no user or assistant turn to hand off.');
  const ports = portsOf(call);
  const key = ledgerKey(resolved.sourceSessionId, call.workspace.root);
  const lookup = newestLedgerRecord(call.stateRoot, call.workspace.key, key, ports);
  if (lookup.number > 0 && !args.fresh) {
    return { form: 'reuse', reuse: { record: lookup.record, newerTurns: lookup.record ? newerTurns(reading.outline, lookup.record.handoffEnd) : null } };
  }
  const selection = select(reading.turns, LIMITS.budgetBytes);
  const gaps = gapReport(reading, selection);
  const prompt = seedPrompt(gaps, render(selection, randomBytes(8).toString('hex')));
  const transferId = randomBytes(16).toString('hex');
  const record = {
    schemaVersion: SCHEMA_VERSION,
    transferId,
    sessionId: call.sessionId,
    sourceSessionId: resolved.sourceSessionId,
    sourcePath: resolved.realPath,
    sourceBytes: bytes,
    handoffEnd: selection.handoffEnd,
    payloadDigest: sha256(prompt),
    counts: countsOf(reading, selection, Buffer.byteLength(prompt)),
    loadDisclosure: await ports.loadDisclosure(call.workspace.root, call.env),
    ledgerKey: key,
    ledgerNumber: lookup.number,
    fresh: Boolean(args.fresh),
    destination: { workspaceRoot: call.workspace.root, workspaceKey: call.workspace.key },
    createdAt: new Date(call.nowMs).toISOString(),
    expiresAt: new Date(call.nowMs + PENDING_LIFETIME_MS).toISOString(),
    disclosureVersion: disclosureVersion('transfer'),
  };
  const paths = writePending(call.stateRoot, call.workspace.key, record, prompt);
  return { form: 'preview', record, handoffPath: paths.handoff };
};

/**
 * Reads the pending handoff file without following a link, for the digest of the confirm.
 *
 * @param {string} path - The path of the pending handoff file.
 * @returns {Buffer | null} The bytes, or null when the file is missing, a link or not a regular file.
 */
const pendingBytes = (path) => {
  let fd;
  try {
    // SAFETY: O_NOFOLLOW refuses a link in place of the pending file; Windows lacks the flag.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    return fstatSync(fd).isFile() ? readFileSync(fd) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/**
 * Finds the pending record of a transfer of the calling session.
 *
 * @param {TransferCall} call - The facts of the call.
 * @param {string} transferId - The transfer id.
 * @returns {import('./state-transfers.mjs').PendingRecord | null} The record, or null for a malformed id, a missing record or another session's record.
 */
const ownPending = (call, transferId) => {
  if (!TRANSFER_ID.test(transferId) || !call.sessionId) return null;
  const record = readPending(call.stateRoot, call.workspace.key, transferId, portsOf(call));
  return record && record.sessionId === call.sessionId ? record : null;
};

const seedRequestOf = (call, record, consentedAt) => ({
  schemaVersion: SCHEMA_VERSION,
  kind: 'seed',
  sessionId: call.sessionId,
  placement: call.placement ?? null,
  workspaceRoot: record.destination.workspaceRoot,
  workspaceKey: record.destination.workspaceKey,
  flags: {},
  rawArguments: `--confirm ${record.transferId}`,
  model: null,
  effort: null,
  write: false,
  resume: null,
  wait: false,
  profile: 'transfer-seed',
  transferId: record.transferId,
  sourceSessionId: record.sourceSessionId,
  sourcePath: record.sourcePath,
  sourceBytes: record.sourceBytes,
  handoffEnd: record.handoffEnd,
  handoffBytes: record.counts.handoffBytes,
  payloadDigest: record.payloadDigest,
  ledgerKey: record.ledgerKey,
  ledgerNumber: record.ledgerNumber,
  handoffSummary: handoffSummaryOf(record.counts),
  consentedAt,
  createdAt: consentedAt,
});

/**
 * Runs the confirm: checks the pending transfer in a fixed order, creates the consent record and launches the seed job.
 *
 * The checks are the pending record, its session, its expiry, a missing consent record, the
 * digest of the pending handoff file with the disclosure version, and the newest ledger number.
 * The confirm reads no transcript, so a change of the transcript after the preview changes
 * nothing that leaves. The launch moves the pending handoff file into the job folder. No seed
 * job launches while the seed rules are inactive.
 *
 * @param {TransferCall} call - The facts of the call.
 * @param {string} transferId - The transfer id that the preview printed.
 * @returns {Promise<ConfirmOutcome>} The launched job, the reuse output or the command error.
 */
export const confirm = async (call, transferId) => {
  const ports = portsOf(call);
  const record = ownPending(call, transferId);
  if (!record) return failure('transfer_unknown', UNKNOWN_TRANSFER);
  if (call.nowMs > Date.parse(record.expiresAt)) return failure('transfer_expired', 'The preview expired after 30 minutes. Run /agy:transfer for a new preview.');
  if (consentExists(call.stateRoot, call.workspace.key, transferId, ports)) {
    return failure('transfer_used', 'This transfer was confirmed before. Run /agy:status to follow its seed job.');
  }
  const paths = pendingPaths(call.stateRoot, call.workspace.key, transferId);
  const bytes = pendingBytes(paths.handoff);
  if (!bytes || sha256(bytes) !== record.payloadDigest || record.disclosureVersion !== disclosureVersion('transfer')) {
    return failure('transfer_changed', 'The pending handoff file or the transfer disclosure changed after the preview, so nothing was sent. Run /agy:transfer for a new preview.');
  }
  const lookup = newestLedgerRecord(call.stateRoot, call.workspace.key, record.ledgerKey, ports);
  if (lookup.number !== record.ledgerNumber) return { form: 'reuse', reuse: { record: lookup.record, newerTurns: null } };
  const consentedAt = new Date(call.nowMs).toISOString();
  const consent = { schemaVersion: SCHEMA_VERSION, transferId, sessionId: call.sessionId, at: consentedAt, payloadDigest: record.payloadDigest };
  if (!createConsent(call.stateRoot, call.workspace.key, consent)) {
    return failure('transfer_used', 'This transfer was confirmed before. Run /agy:status to follow its seed job.');
  }
  const launched = ports.launch({
    stateRoot: call.stateRoot,
    workspace: { root: record.destination.workspaceRoot, key: record.destination.workspaceKey },
    request: seedRequestOf(call, record, consentedAt),
    assets: [],
    companionPath: COMPANION_ENTRY,
    moves: [{ from: paths.handoff, name: 'handoff.txt' }],
  });
  return { form: 'launched', jobId: launched.jobId, jobDir: launched.jobDir, firstRunNotice: launched.firstRunNotice ?? null };
};

/**
 * Runs the discard: removes both pending files of a transfer of the calling session.
 *
 * A transfer with a consent record keeps its pending record and ends with `transfer_used`, because
 * its handoff already belongs to the seed job.
 *
 * @param {TransferCall} call - The facts of the call.
 * @param {string} transferId - The transfer id that the preview printed.
 * @returns {DiscardOutcome} The removed files or the command error.
 */
export const discard = (call, transferId) => {
  const record = ownPending(call, transferId);
  if (!record) return failure('transfer_unknown', UNKNOWN_TRANSFER);
  // WHY: after a confirm the handoff belongs to the seed job, and the pending record must stay so that a later confirm meets the consent check.
  if (consentExists(call.stateRoot, call.workspace.key, transferId, portsOf(call))) return failure('transfer_used', CONFIRMED_DISCARD);
  return { form: 'discarded', removed: removePending(call.stateRoot, call.workspace.key, transferId) };
};

/**
 * Prunes the records of the workspace of a transfer call; a failed prune never blocks the transfer.
 *
 * @param {TransferCall} call - The facts of the call.
 * @returns {boolean} True when the prune ran.
 */
export const pruneWorkspace = (call) => {
  try {
    portsOf(call).prune(call.stateRoot, call.workspace.key, call.nowMs);
    return true;
  } catch {
    // WHY: the prune is housekeeping that the next call repeats, and the confirm checks the expiry itself.
    return false;
  }
};
