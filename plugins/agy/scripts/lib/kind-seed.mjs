// SPDX-License-Identifier: Apache-2.0
/** @file Implements the seed job kind: a transfer-seed run that seeds a new agy conversation with the rendered handoff. */

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import * as backend from './backend.mjs';
import { compare } from './fingerprint.mjs';
import * as git from './git.mjs';
import { driftSummary } from './kind-review.mjs';
import { renderTransferResult } from './render-transfer.mjs';
import { SCHEMA_VERSION, createExclusive, readChecked, readRecord } from './state.mjs';
import { createLedgerRecord, newestLedgerRecord } from './state-transfers.mjs';
import { driftNote } from './task-result.mjs';

/**
 * The request of a seed job, `workspaces/<key>/jobs/<job id>/request.json`. It holds no transcript text.
 *
 * The base fields are those of `import('./job-control.mjs').JobRequest`. The transfer handler
 * writes the record once through the launcher.
 *
 * @typedef {object} SeedRequest
 * @property {'seed'} kind - The job kind.
 * @property {'transfer-seed'} profile - The permission profile of the run.
 * @property {string | null} sessionId - The Claude session that confirmed the transfer.
 * @property {string} workspaceRoot - The real path of the repository root, the cwd of the seed run.
 * @property {string} workspaceKey - The workspace key.
 * @property {null} model - Always null, so the argv holds no `--model`.
 * @property {null} effort - Always null, so the argv holds no `--effort`.
 * @property {null} resume - Always null, so the argv holds no `--conversation`.
 * @property {string} transferId - The confirmed transfer.
 * @property {string} sourceSessionId - The source session id of the ledger key.
 * @property {string} sourcePath - The real path of the transcript.
 * @property {number} sourceBytes - The byte length that the preview read.
 * @property {import('./transcript.mjs').TurnPosition | null} handoffEnd - The position of the last kept turn.
 * @property {number} handoffBytes - The size of `handoff.txt`.
 * @property {string} payloadDigest - The sha256 of `handoff.txt`, the bytes that the user consented to.
 * @property {string} ledgerKey - The ledger key of the source session and the workspace root.
 * @property {number} ledgerNumber - The newest ledger number of the key at the preview.
 * @property {{keptTurns: number, bytes: number, redactions: number, gapSummary: string}} handoffSummary - The counts that the transfer result shows, without transcript text.
 * @property {string} consentedAt - The time of the consent record.
 * @property {string} createdAt - The creation time.
 */

/**
 * The seed part of `result.json`. The keys join the result record of the worker.
 *
 * @typedef {object} SeedResult
 * @property {string | null} conversationId - The seeded conversation, or null when init gave none.
 * @property {{bytes: number, digest: string}} handoff - The size and digest of the removed `handoff.txt`.
 * @property {{bytes: number, digest: string} | null} prompt - The size and digest of the removed `prompt.ndjson`, or null when the worker wrote none.
 * @property {{number: number, created: boolean} | null} ledger - The ledger number that a completed or degraded seed tried and whether its create won; null for any other seed.
 * @property {NonNullable<ReturnType<typeof driftSummary>> | import('./task-result.mjs').DriftNote[]} drift - The bounded drift summary when both listings are available, or an array of notes for the available records.
 */

/** The file names of the seed job folder that this kind reads, writes or removes. */
const FILES = Object.freeze({ handoff: 'handoff.txt', prompt: 'prompt.ndjson', drift: 'fingerprint.json' });
// WHY: the seed class cap is 6 min, and agy's own print timeout ends the turn 3 min before the cap.
const SEED_PRINT_TIMEOUT = '3m';
const USABLE_STATES = new Set(['completed', 'degraded']);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const preparationError = (message, extra = {}) => Object.assign(new Error(message), { failureClass: 'preparation_failed', ...extra });

/**
 * Reads the handoff file as a regular file without following a link.
 *
 * @param {string} path - The path of `handoff.txt`.
 * @returns {Buffer} The bytes of the file.
 * @throws {Error} When the file is missing, a link or not a regular file.
 */
const readHandoffBytes = (path) => {
  // SAFETY: O_NOFOLLOW makes the open fail on a link, so the run never sends the target of a planted link; Windows lacks the flag and opens normally.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw preparationError('The handoff file of this seed job is not a regular file.');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
};

const checkedHandoff = (job) => {
  const bytes = (() => {
    try {
      return readHandoffBytes(join(job.dir, FILES.handoff));
    } catch (error) {
      throw error.failureClass ? error : preparationError(`The handoff file of this seed job cannot be read (${error.code ?? error.message}).`);
    }
  })();
  if (bytes.length !== job.request.handoffBytes || sha256(bytes) !== job.request.payloadDigest) {
    throw preparationError('The handoff file of this seed job differs from the bytes that the user consented to, so the seed sends nothing.');
  }
  return bytes.toString('utf8');
};

/**
 * Reads the newest ledger number of the seed's key and fails the job before any agy process when a newer record exists.
 *
 * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
 * @param {import('./state-transfers.mjs').RecordReader} reader - The checked reader of the ledger record.
 * @returns {{ledgerNumberAtPreview: number, newestLedgerNumber: number}} The ledger numbers of the check.
 * @throws {Error} With the class `transfer_superseded` and the job facts of the newer record when the ledger holds a newer number.
 */
const ledgerCheck = (job, reader) => {
  const { request, stateRoot } = job;
  const lookup = newestLedgerRecord(stateRoot, request.workspaceKey, request.ledgerKey, reader);
  const transfer = { ledgerNumberAtPreview: request.ledgerNumber, newestLedgerNumber: lookup.number };
  if (lookup.number <= request.ledgerNumber) return transfer;
  throw Object.assign(new Error('A newer transfer of this session seeded a conversation first, so this seed sent nothing.'), {
    failureClass: 'transfer_superseded',
    jobFacts: { transfer: { ...transfer, newer: lookup.record } },
  });
};

/**
 * Takes a drift record of the repository; a failed record never fails a seed.
 *
 * @param {string} root - The repository root.
 * @returns {Promise<import('./git.mjs').DriftRecord | null>} The record, or null when it cannot be taken.
 */
const driftOf = async (root) => {
  try {
    return await git.driftRecord(root);
  } catch {
    return null;
  }
};

const unlinkQuietly = (path) => {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

/**
 * Builds the transfer result input of one seed job from its result input.
 *
 * @param {import('./kinds.mjs').ResultInput} input - The job id, request, facts, outcome, job facts and nonce.
 * @returns {import('./render-transfer.mjs').TransferResultInput} The values that the transfer result view renders.
 */
const resultInputOf = ({ jobId, request, facts, outcome, jobFacts }) => {
  const newer = jobFacts?.transfer?.newer ?? null;
  return {
    form: 'seed',
    jobId,
    outcome: { state: outcome.state, failureClass: outcome.failureClass, schemaErrors: [], ...(outcome.message ? { message: outcome.message } : {}) },
    conversationId: facts?.conversationId ?? null,
    agyVersion: facts?.agyVersion ?? null,
    response: facts?.response ?? null,
    workspaceRoot: request.workspaceRoot,
    handoff: request.handoffSummary ?? { keptTurns: 0, bytes: request.handoffBytes ?? 0, redactions: 0, gapSummary: 'no summary recorded' },
    ledger: jobFacts?.ledger ?? null,
    superseded: outcome.failureClass === 'transfer_superseded' && newer ? { record: newer, newerTurns: null } : null,
  };
};

/**
 * Builds the seed kind over a checked record reader, so a test can read the ledger without the state-root reader.
 *
 * @param {import('./state-transfers.mjs').RecordReader} reader - The checked reader of ledger records.
 * @returns {import('./kinds.mjs').KindHandler & {afterLeases: (job: import('./kinds.mjs').JobContext) => Promise<object>}} The seed kind handler.
 */
export const seedKindWith = (reader) => Object.freeze({
  /**
   * Prepares the job folder and returns the run settings.
   *
   * The run starts in the real path of the repository root and loads every repository
   * customization. The turn text is `handoff.txt`, so the run sends exactly the consented bytes.
   * The preparation checks the size and digest of `handoff.txt` and reads the newest ledger number.
   * A newer number fails the job with `transfer_superseded` before any agy process; `afterLeases`
   * repeats the check under the transfer lease. The settings request the transfer lease, the
   * permissions probe and the init checks, and record the prompt only by its length and digest.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @returns {Promise<import('./kinds.mjs').KindSettings>} The run settings.
   * @throws {Error} With the class `preparation_failed` for a changed or unreadable handoff, or `transfer_superseded` for a newer ledger record.
   */
  prepare: async (job) => {
    const { request } = job;
    const handoff = checkedHandoff(job);
    const transfer = ledgerCheck(job, reader);
    const before = await driftOf(request.workspaceRoot);
    if (before) createExclusive(join(job.dir, FILES.drift), before);
    const stdin = backend.encodeTurn({ turnText: handoff });
    return {
      permissionProfile: 'transfer-seed',
      customizationProfile: 'inherit',
      cwd: request.workspaceRoot,
      addDirs: [],
      schemaPath: null,
      templatePath: join(job.dir, FILES.handoff),
      printTimeout: SEED_PRINT_TIMEOUT,
      expectation: { schema: null },
      permissionsProbe: true,
      initCheck: { profile: 'transfer-seed', cwd: request.workspaceRoot, permissionMode: 'request-review', agentAbsent: true, schemaAbsent: true },
      promptRecord: 'digest',
      leases: [{ kind: 'transfer', key: request.ledgerKey }],
      jobFacts: { transfer, prompt: { bytes: Buffer.byteLength(stdin), digest: sha256(stdin) } },
    };
  },
  /**
   * Repeats the ledger check after the worker took the transfer lease, so two seeds of one key seed one conversation.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @returns {Promise<object>} The job facts of the check.
   * @throws {Error} With the class `transfer_superseded` when the ledger holds a newer number.
   */
  afterLeases: async (job) => ({ transfer: ledgerCheck(job, reader) }),
  /**
   * Returns the turn text: the whole seed prompt of `handoff.txt`, unchanged.
   *
   * The preview rendered the prompt with its nonce, so the turn needs no further rendering.
   *
   * @param {SeedRequest} request - The content of `request.json`.
   * @param {string} template - The content of `handoff.txt`, which `prepare` names as the template.
   * @returns {string} The turn text.
   */
  buildPrompt: (request, template, values, commandMode) => template,
  /**
   * Takes the drift record after the drain; drift never fails a seed.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @param {import('./agy-events.mjs').RunFacts} facts - The facts of the run.
   * @returns {Promise<object>} The job facts with both drift records.
   */
  verify: async (job, facts) => ({ drift: { before: readRecord(join(job.dir, FILES.drift)) ?? null, after: await driftOf(job.request.workspaceRoot) } }),
  /**
   * Creates the next ledger record for a completed or degraded seed with a conversation id.
   *
   * The record takes the number of the preview plus one through an exclusive create, so a seed of
   * the same key that won first keeps its record, and this seed reports the lost create.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @param {import('./outcome.mjs').Classification} classification - The classification of the job.
   * @param {import('./agy-events.mjs').RunFacts | null} facts - The facts of the run.
   * @returns {Promise<object>} The job facts `{ledger: {number, created}}`, or none for any other seed.
   */
  beforeResult: async (job, classification, facts) => {
    const { request, stateRoot } = job;
    if (!USABLE_STATES.has(classification.outcome.state) || !facts?.conversationId) return {};
    const number = request.ledgerNumber + 1;
    const created = createLedgerRecord(stateRoot, request.workspaceKey, {
      schemaVersion: SCHEMA_VERSION,
      key: request.ledgerKey,
      number,
      sourceSessionId: request.sourceSessionId,
      sourcePath: request.sourcePath,
      workspaceRoot: request.workspaceRoot,
      conversationId: facts.conversationId,
      handoffEnd: request.handoffEnd,
      payloadDigest: request.payloadDigest,
      agyVersion: facts.agyVersion ?? null,
      seedJobId: job.id,
      consentedAt: request.consentedAt,
      createdAt: new Date().toISOString(),
    });
    return { ledger: { number, created } };
  },
  /**
   * Builds the stored result and the transfer result rendering.
   *
   * A completed or degraded seed prints the conversation id and its resume lines. A failed seed
   * prints the conversation id when init gave one and the clean command as text. A superseded
   * seed prints the reuse output of the newer ledger record.
   *
   * Bounded drift lists let the gate attribute named paths while leaving room for the agy response.
   *
   * @param {import('./kinds.mjs').ResultInput} input - The job id, request, facts, outcome and nonce.
   * @returns {import('./kinds.mjs').KindResult} The stored result, whose payload is a SeedResult.
   */
  buildResult: (input) => {
    const { request, facts, jobFacts } = input;
    const renderInput = resultInputOf(input);
    const { before, after } = jobFacts?.drift ?? {};
    const drift = before?.fingerprint && after?.fingerprint
      ? driftSummary({ before, after, change: compare(before.fingerprint, after.fingerprint) })
      : [before, after].map(driftNote).filter(Boolean);
    /** @type {SeedResult} */
    const payload = {
      conversationId: facts?.conversationId ?? null,
      handoff: { bytes: request.handoffBytes, digest: request.payloadDigest },
      prompt: jobFacts?.prompt ?? null,
      ledger: renderInput.ledger,
      drift,
    };
    return { payload, renderInput, rendered: renderTransferResult(renderInput, input.nonce) };
  },
  /**
   * Runs the per-kind cleanup after the terminal state.
   *
   * It removes `handoff.txt` and `prompt.ndjson`, because copies of sent text leave the job
   * folder at the terminal state. A missing file counts as removed.
   *
   * @param {import('./kinds.mjs').JobContext} job - The job folder and request.
   * @param {import('./outcome.mjs').Outcome} outcome - The classified outcome.
   * @returns {Promise<void>} Settles when the cleanup ends.
   */
  afterTerminal: async (job, outcome) => {
    unlinkQuietly(join(job.dir, FILES.handoff));
    unlinkQuietly(join(job.dir, FILES.prompt));
  },
});

/** The seed kind: one prompt-only run under transfer-seed that creates the seeded conversation. */
export const seedKind = seedKindWith({ readChecked });
