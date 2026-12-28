// SPDX-License-Identifier: Apache-2.0
/** @file Uses the right to start one attempt: takes it once, checks that it still holds, lets agy and then the announced commands run, and notes in the journal how far it got and how it ended. */

import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { layOut, runAgent } from './agent-run.mjs';
import { openHome } from './agy-home.mjs';
import { filesAfter } from './changeset.mjs';
import { BATCH_SECONDS, haveEnded, runBatch } from './command-batch.mjs';
import { hasAgentEnded } from './diagnosis.mjs';
import { faultOf } from './outcome.mjs';
import { isStale, presentProblem } from './grant.mjs';
import { openJournal } from './journal.mjs';
import { conversationOf } from './attempt-rule.mjs';
import { storedOrNull } from './path-trust.mjs';
import { identity } from './process.mjs';
import { writeChanges } from './project-changes.mjs';
import { CHECK_ROOM, checkProject, takeBaseline } from './project-check.mjs';
import { VIEW_LIMITS } from './project-view.mjs';
import { withoutTexts } from './redact-logs.mjs';
import { Refused, refuse } from './refusal.mjs';
import { rememberedLimits } from './remembered-limits.mjs';
import { CHANGES, CONTEXT, LIST, PATCH, PROJECT, agentOf, placesFor, toolsFor } from './run-rules.mjs';
import { openState } from './state-root.mjs';
import { stepKeeper } from './steps-file.mjs';
import { bounds, capOf } from './supervision.mjs';
import { takeChanges } from './take-changes.mjs';
import { addObject, measureObject, sealContent, sealObject } from './task-objects.mjs';
import { answerOf, changesOf, checkOf, copyAt, logOf, objectAt, objectPlace, patchPlace, runOf } from './task-places.mjs';
import { RUN } from './task-records.mjs';
import { viewFor } from './task-view.mjs';
import { differencesIn, emptyCopy } from './view-copy.mjs';
import { showWork } from './work-patch.mjs';

const MIB = 1024 * 1024;
const SECOND = 1000;

// What agy may write, and what is kept of its answer and its log. These are upper sizes that count against the limits of the installation until the real ones are known.
const RUN_ROOM = Object.freeze({ bytes: 32 * MIB, entries: 1000 });
const ANSWER_ROOM = Object.freeze({ bytes: 64 * MIB, entries: 1 });
const LOG_ROOM = Object.freeze({ bytes: MIB / 2, entries: 1 });

const readsFiles = ({ effective }) => effective.read.length > 0;

/**
 * Lists what a run keeps on the disk, with the upper sizes.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @returns {{answer: object, log: object, check?: object, folder: object}} The files for the answer, for the log and, with a project, for its check; and the folder in which agy works.
 */
export const objectsOf = (form) => {
  const copy = readsFiles(form) ? VIEW_LIMITS : { bytes: 0, files: 0 };
  return {
    answer: { ...answerOf(form.task.attempt), ...ANSWER_ROOM },
    log: { ...logOf(form.task.attempt), ...LOG_ROOM },
    ...(readsFiles(form) ? { check: { ...checkOf(form.task.attempt), ...CHECK_ROOM } } : {}),
    folder: { ...runOf(form.task.attempt), bytes: RUN_ROOM.bytes + copy.bytes, entries: RUN_ROOM.entries + copy.files },
  };
};

const KIND = 'read';

// The caller of a task can make the time of agy shorter, never longer.
const agySecondsOf = ({ limits }) => Math.min(limits.seconds ?? Infinity, capOf(KIND) / SECOND);

/**
 * Finds the longest time that an attempt may take, with its commands.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @returns {number} The seconds.
 */
export const secondsOf = (form) => agySecondsOf(form) + (form.commands.length === 0 ? 0 : BATCH_SECONDS);

/**
 * Finds the bounds of a run.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @returns {import('./supervision.mjs').Bounds} The bounds.
 */
export const boundsOf = (form) => bounds(KIND, { shorter: { classCapMs: agySecondsOf(form) * SECOND } });

// The time of the claim stands in the journal, below the head that the server handed over. Without a readable journal there is no claim.
const claimIn = (look, { task }) => (look.ok ? look.records.find(({ kind, action, attempt }) => kind === 'release' && action === RUN && attempt === task.attempt)?.at : undefined) ?? Infinity;

const STOP_CODES = Object.freeze({ startup: 'startup_timeout', root_vanished: 'records_lost', workspace_removed: 'folder_lost' });

// What agy itself says about its account, its network or its limits. It names the cause of an end that otherwise reads as an error without one.
const causeIn = ({ facts, startup, billing }) => (facts?.conversationNotFound ? 'conversation_not_found' : billing.failureClass ?? startup.matches[0]?.failureClass ?? null);
const WITHOUT_CAUSE = Object.freeze(['agent_error', 'incomplete_run', 'startup_timeout', 'no_answer']);

/**
 * Names how a run ended, for its last record.
 *
 * A stop after the result does not take the result back, so such a run ends as its result says.
 *
 * @param {import('./agent-run.mjs').RunReport} report - What became of the run.
 * @param {object | null} [schema] - The form that the answer must fit.
 * @returns {{outcome: 'completed' | 'failed' | 'cancelled' | 'stopped' | 'refused', code: string}} The end.
 */
export const endOf = (report, schema = null) => {
  if (report.state !== 'ran') return { outcome: report.state === 'cancelled' ? 'cancelled' : 'refused', code: report.code };
  const { stop, facts, foreign } = report;
  const caused = (outcome, code) => ({ outcome, code: WITHOUT_CAUSE.includes(code) ? causeIn(report) ?? code : code });
  // WHY: such a step can be read after agy gave its result or ended, when no stop is noted for it any more.
  if (foreign !== null) return { outcome: 'stopped', code: 'foreign_step' };
  if (stop && stop.phase !== 'after_result') return stop.trigger === 'cancel' ? { outcome: 'cancelled', code: 'cancelled' } : caused('stopped', STOP_CODES[stop.trigger] ?? stop.trigger);
  if (facts.pluginStop) return { outcome: facts.pluginStop.reason === 'cancelled' ? 'cancelled' : 'refused', code: facts.pluginStop.reason };
  // How a stopped agy exits is the work of the stop and says nothing about its result.
  const fault = faultOf(stop ? { ...facts, exit: { code: 0, signal: null } } : facts, schema);
  return fault === null ? { outcome: 'completed', code: 'ok' } : caused('failed', fault);
};

/**
 * Puts the copy of the project, the list of its files and what changed in it into the working folder of agy.
 *
 * @param {import('./submission.mjs').SealedForm} form - The sealed form.
 * @param {{folder: string, files: string}} folders - The folder of the run and the working folder in it.
 * @param {Record<string, string | undefined>} env - The surrounding environment.
 * @returns {Promise<{ok: true, manifest: import('./project-view.mjs').ViewManifest, shown: object | null} | (import('./refusal.mjs').Refusal & {manifest?: import('./project-view.mjs').ViewManifest})>} What the copy holds and what stayed out, and the changes with the moment since which they count, or null when nobody asked for them; or the refusal, with what the copy holds already.
 */
const copyProject = async (form, { folder, files }, env) => {
  const target = join(files, PROJECT);
  mkdirSync(target, { mode: 0o700 });
  const view = await viewFor(form, { target, env });
  if (!view.ok) return view;
  const { manifest, closed } = view;
  const { workspace, effective: { read }, changes } = form;
  writeFileSync(join(files, LIST), manifest.files.map(({ path }) => `${path}\n`).join(''), { mode: 0o600 });
  if (changes === null) return { ok: true, manifest, shown: null };
  const shown = await writeChanges({ root: storedOrNull(workspace), read, closed, manifest }, changes, { copy: target, list: join(files, CHANGES), patch: join(files, PATCH), scratch: join(folder, 'compared') }, { env });
  return shown.ok ? { ok: true, manifest, shown: { since: shown.since, list: shown.changes } } : { ...shown, manifest };
};

/**
 * Puts everything in place that agy finds at its start, and proves the isolation for exactly these places.
 *
 * @returns {Promise<({ok: true, order: object, isolation: import('./agent-isolation.mjs').Isolation, given: object} | import('./refusal.mjs').Refusal) & {manifest?: import('./project-view.mjs').ViewManifest | null}>} The parts of the run, and what the model service can get to see; or the refusal, after which nothing starts. With what the copy of the project holds, if there is one.
 */
const prepareRun = async ({ form, texts, program, conversation }, folder, { state, isolate, env }) => {
  const folders = layOut(folder);
  const { key } = form.task;
  const hasProject = readsFiles(form);
  const view = hasProject ? await copyProject(form, folders, env) : { ok: true, manifest: null, shown: null };
  if (!view.ok) return view;
  const { manifest } = view;
  const kept = (path, text) => {
    if (text !== null) writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
    return text === null ? null : path;
  };
  const context = kept(join(folders.files, CONTEXT), texts.context);
  const schema = kept(join(folders.settings, 'answer-schema.json'), texts.outputSchema);
  const { write } = form.effective;
  const tools = toolsFor(write);
  const agent = agentOf({ conversation: conversation.first, files: folders.files, hasProject, hasContext: context !== null, since: view.shown?.since.about, write });
  const earlier = conversation.ran.map((one) => join(objectPlace(state, key, runOf(one)), 'files'));
  const opened = openHome(state, key, agent);
  if (!opened.ok) return { ...opened, manifest };
  const { home } = opened;
  const reserved = [storedOrNull(env.HOME ?? homedir()), dirname(state.folder)];
  const isolation = await isolate({ program: program.path, folders, copy: write.length > 0 ? join(folders.files, PROJECT) : null, home, stateFolder: state.folder, reserved });
  if (!isolation.ok) return { ...isolation, manifest };
  return {
    ok: true,
    manifest,
    order: { program, folders, home, agent: agent.name, tools, writable: placesFor(folders.files, write), earlier, chosen: { ...form.options, schema, conversation: form.resume?.conversation ?? null } },
    isolation,
    given: { ...form.input, instructions: agent.text, tools, project: manifest, changes: view.shown, isolation: { provider: isolation.provider, limits: isolation.limits } },
  };
};

/**
 * Runs the announced commands. The answer is kept before this, and no fault of a command takes it back.
 *
 * @returns {Promise<boolean>} Whether every program of them is known to have ended. Without results the report says that nobody knows what became of the commands.
 */
const runCommands = async (form, shown, port) => {
  try {
    return haveEnded(await runBatch(form, shown, port) ?? []);
  } catch {
    return false;
  }
};

// An error of the disk or a refusal as an answer. Any other error is a fault of the component.
const asRefusal = (about) => (error) => {
  if (error instanceof Refused) return error.refusal;
  if (typeof error.code !== 'string' || error.code.startsWith('ERR_')) throw error;
  return refuse('state_unavailable', `${about} could not be written to the disk (${error.code}).`);
};

/**
 * Keeps the patch that shows the sealed changes of a task. Without it the set still counts.
 *
 * @returns {Promise<{object: string, missing: object[]} | import('./refusal.mjs').Refusal>} The object of the patch with the changes that it does not show, or why there is none.
 */
const sealPatch = async (work, places, { workspace, task }, { state, journal, env, now }) => {
  const shown = await showWork(work, { ...places, project: workspace }, env).catch(asRefusal('The patch'));
  if (shown.ok === false) return shown;
  const file = addObject(state, journal, { ...patchPlace(task.attempt), bytes: Buffer.byteLength(shown.text), entries: 1 }, { now });
  if (!file.ok) return file;
  const sealed = sealContent(state, journal, file, shown.text, { now });
  return sealed.ok ? { object: file.object, missing: shown.missing } : sealed;
};

/**
 * Seals what a task with the right to write changed in its copy of the project.
 *
 * WHY: a program that may still run could change the copy after this look. So without the proof that
 * all have ended there is no set.
 *
 * @returns {Promise<import('./project-check.mjs').SealedWork | import('./refusal.mjs').Refusal>} The sealed set, or why there is none.
 */
const sealWork = async ({ copy, scratch }, manifest, { form, agentHasEnded }, port) => {
  const { state, journal, now } = port;
  if (!agentHasEnded) return refuse('source_unsettled', 'Nobody can prove that every program of the run has ended.');
  const file = { object: null };
  const open = (bytes) => {
    const added = addObject(state, journal, { ...changesOf(form.task.attempt), bytes, entries: 1 }, { now });
    if (added.ok) file.object = added.object;
    return added;
  };
  const taken = await takeChanges(copy, manifest, { write: form.effective.write, open }).catch(asRefusal('The changes'));
  // A set that broke off is closed as well, or its room would stay taken. No digest names it, so nobody takes it for one.
  const sealed = file.object === null ? taken : sealObject(state, journal, file.object, { now });
  const refused = [taken, sealed].find(({ ok }) => !ok);
  return refused ?? { ...taken, object: file.object, patch: await sealPatch(taken, { copy, scratch }, form, port) };
};

// What agy changed in its copy without the right to do so; null when nobody can tell.
const writtenIn = (place, manifest, work) => {
  if (!manifest) return [];
  if (work === null) return differencesIn(place, manifest.files);
  return work.ok ? work.problems.filter(({ problem }) => problem === 'outside_right').map(({ path }) => path) : null;
};

/**
 * Does what is left to do in the folder of a run: seals the changes of a task that may write, lets the announced commands run, removes the copy of the project and seals the folder.
 *
 * WHY: nothing of a task goes without a release, except this copy. It goes only once every program
 * of the attempt has provably ended and the answer is kept, which holds the list of its files with
 * their digests. What a task changed there goes with it only after it was sealed. And the commands
 * come after that, so nothing that they do can get into the changes.
 *
 * @returns {Promise<Parameters<typeof checkProject>[1]>} Whether every program of the attempt has provably ended, what agy changed without the right to do so, and the sealed changes.
 */
const closeFolder = async (folder, { form, report, end, isKept, answer, manifest }, port) => {
  const { state, journal, now } = port;
  const place = copyAt(state, form.task.key, form.task.attempt);
  const agentHasEnded = hasAgentEnded(report);
  const hasWorked = report.state === 'ran' && form.effective.write.length > 0;
  const mayRun = isKept && end.outcome === 'completed' && form.commands.length > 0;
  // WHY: the folder was reserved with its upper size, and beside that the changes and the copy for the commands would have no room.
  if ((mayRun || hasWorked) && agentHasEnded) measureObject(state, journal, folder.object);
  const work = hasWorked ? await sealWork({ copy: place, scratch: join(folder.path, 'shown') }, manifest, { form, agentHasEnded }, port) : null;
  const files = filesAfter(manifest?.files ?? [], work?.changes ?? []);
  const haveCommandsEnded = !mayRun || await runCommands(form, { from: place, files, refusal: work?.ok === false ? work : null, answer }, { ...port, agentHasEnded });
  const written = writtenIn(place, manifest, work);
  if (manifest && isKept && agentHasEnded && haveCommandsEnded) emptyCopy(place, files);
  // WHY: a folder in which a run may still write has no final content, so it stays open. After a mere question it is sealed all the same, or the room that was reserved for a whole run would stay taken.
  if (agentHasEnded || report.state !== 'ran') sealObject(state, journal, folder.object, { now });
  return { isFinal: agentHasEnded && haveCommandsEnded, written, work };
};

// The texts of an attempt that its log must not repeat.
const textsIn = ({ text, context }, { facts }) => {
  const { response = null, responseText = null, structuredOutput = null } = facts ?? {};
  return [text, context, response, responseText, structuredOutput && JSON.stringify(structuredOutput)];
};

// Takes the room of several objects, one after the other, up to the first that is refused.
const takeRoom = (state, journal, plans, now) => {
  const files = {};
  for (const [name, plan] of Object.entries(plans)) {
    const added = addObject(state, journal, plan, { now });
    if (!added.ok) return { files, refusal: added };
    files[name] = added;
  }
  return { files, refusal: null };
};

/**
 * Carries out an attempt whose right to start was taken, and keeps its answer, its log and what became of the project.
 *
 * WHY: all room is taken first. A shortage then refuses the start, instead of losing what the model
 * has already said. Once there is a place for the answer, every refusal goes into it, which also
 * closes it; an open one would keep its room for good.
 *
 * @returns {Promise<{outcome: string, code: string}>} The end to note. Everything that the attempt keeps is closed by then, as far as its programs have ended.
 */
const carryOut = async ({ form, texts, program }, { state, journal, note, ask, now, env }, { instance, isolate, boundsFor, batch }) => {
  const { answer: planOfAnswer, ...plans } = objectsOf(form);
  const before = journal.look();
  const conversation = conversationOf(before, form.task.attempt);
  // WHY: each answer names only the one before it in its conversation, and that one names the next, so all of them hold together.
  const needs = conversation.ran.slice(-1).flatMap((one) => objectAt(before.view, answerOf(one))?.object ?? []);
  const answer = addObject(state, journal, { ...planOfAnswer, needs }, { now });
  if (!answer.ok) return { outcome: 'refused', code: answer.code };
  const { files, refusal } = takeRoom(state, journal, plans, now);
  const baseline = refusal === null && files.check ? await takeBaseline(form.workspace, files.check.path) : null;
  // What the baseline does not need is free for the commands again.
  if (baseline?.ok) measureObject(state, journal, files.check.object);
  const obstacle = refusal ?? (baseline?.ok === false ? baseline : null);
  const ready = obstacle ?? await prepareRun({ form, texts, program, conversation }, files.folder.path, { state, isolate, env });
  const { log = null, ...report } = ready.ok ? await runAgent({ ...ready.order, text: texts.text, limits: boundsFor(form) }, {
    isolation: ready.isolation,
    env,
    ask,
    whenSpawned: ({ pid, version }) => note('spawned', { pid, version }).ok,
    whenReceived: () => note('received', { bytes: form.input.text.bytes, digest: form.input.text.sha256 }),
    whenStep: stepKeeper(files.folder.path, { files: ready.order.folders.files, given: new Set(ready.given.project?.files.map(({ path }) => path)) }),
  }) : { state: 'refused', code: ready.code, reason: ready.reason, remedy: ready.remedy };
  const end = endOf(report, texts.outputSchema === null ? null : JSON.parse(texts.outputSchema));
  const kept = sealContent(state, journal, answer, { version: 1, end, given: ready.given ?? null, report }, { now });
  if (files.log) sealContent(state, journal, files.log, withoutTexts(log ?? '', textsIn(texts, report), env.HOME ?? null), { now });
  const port = { state, journal, env, tools: instance.commandTools, home: storedOrNull(env.HOME ?? homedir()), ask, now, ...batch };
  const closed = files.folder ? await closeFolder(files.folder, { form, report, end, isKept: kept.ok, answer: answer.object, manifest: ready.manifest }, port) : { isFinal: true, written: [], work: null };
  if (files.check) sealContent(state, journal, files.check, await checkProject(baseline, closed), { now });
  return kept.ok ? end : { outcome: 'failed', code: 'answer_not_kept' };
};

/**
 * Uses a grant.
 *
 * The first record takes the right for this program alone, so whoever comes second with the same
 * grant does nothing. Whatever ends the attempt after that is noted, and nothing is tried again.
 *
 * @param {Readonly<import('./grant.mjs').Grant>} grant - The grant.
 * @param {object} port - What this program found out by itself.
 * @param {import('./discovery.mjs').ServerSituation} port.situation - The installation, found again from the start arguments.
 * @param {(places: import('./agent-isolation.mjs').RunPlaces) => Promise<import('./agent-isolation.mjs').Isolation>} port.isolate - Proves the isolation for one run and gives its launchers.
 * @param {Record<string, string | undefined>} port.env - The surrounding environment.
 * @param {(form: import('./submission.mjs').SealedForm) => import('./supervision.mjs').Bounds} [port.boundsFor] - The bounds of a run.
 * @param {Pick<Parameters<typeof runBatch>[2], 'confinement' | 'seconds'>} [port.batch] - The confinement and the time of the commands, where they differ from the usual ones.
 * @param {() => number} [port.now] - The clock in milliseconds.
 * @returns {Promise<{isUsed: boolean, outcome?: string, code: string}>} The end that was noted; or, for a grant that was not used, why not.
 */
export const supervise = async ({ form, texts, program, memory }, { situation, isolate, env, boundsFor = boundsOf, batch = {}, now = Date.now }) => {
  const unused = ({ code }) => ({ isUsed: false, code });
  if (!situation.binding.ok) return unused(situation.binding);
  const { instance } = situation.binding;
  const { workspaces } = situation;
  const opened = openState(instance, { workspaces, create: false });
  if (!opened.ok) return unused(opened);
  const { state } = opened;
  const journal = openJournal(state, form.task.key, { memory });
  const { key: task, attempt } = form.task;
  const note = (kind, fields = {}) => journal.append(() => ({ record: { kind, form: form.digest, task, attempt, at: now(), ...fields } }));

  // WHY: the system gives a number again, for example after a restart of the computer, and a dead supervisor would then seem to live.
  const begun = note('begun', { pid: process.pid, started: (await identity(process.pid))?.startedAt ?? null });
  if (!begun.ok) return unused(begun);

  const ended = (outcome, code) => {
    const noted = note('ended', { outcome, code });
    return { isUsed: true, outcome, code: noted.ok ? code : 'end_not_recorded' };
  };
  const ask = () => {
    const look = journal.look();
    if (!look.ok) return 'lost';
    return look.view.cancelled.includes(attempt) ? 'cancel' : 'go';
  };

  try {
    if (isStale(claimIn(journal.look(), form), now())) return ended('refused', 'start_expired');
    const remembered = rememberedLimits(state, instance);
    if (!remembered.ok) return ended('refused', remembered.code);
    const changed = presentProblem(form, { instance, binding: state.instance, workspaces, remembered: remembered.limits });
    if (changed) return ended('refused', changed.code);

    const { outcome, code } = await carryOut({ form, texts, program }, { state, journal, note, ask, now, env }, { instance, isolate, boundsFor, batch });
    return ended(outcome, code);
  } catch (error) {
    ended('failed', 'supervisor_error');
    throw error;
  }
};
