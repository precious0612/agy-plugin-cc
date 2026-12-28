// SPDX-License-Identifier: Apache-2.0
/** @file Says in one form how an attempt stands: its state with reason and remedy, what it really did, what was checked, and what stays open. */

import { hasAgentEnded, partsAfter, placeOf } from './diagnosis.mjs';
import { judge } from './judgments.mjs';
import { stageOf } from './progress.mjs';
import { REMEDIES } from './refusal.mjs';
import { settledState } from './settlement.mjs';

const AGAIN = 'Submit a new attempt.';
const AS_NEW = 'Submit the work as a new task.';

/** For each way to end that agy or the run itself decides: what happened, and the smallest thing that helps. */
export const ENDS = Object.freeze({
  version_unknown: ['agy did not tell its version in the expected form.', 'Install the Antigravity CLI again, then submit a new attempt.'],
  version_too_old: ['This agy is older than version 1.6.1.', 'Update the Antigravity CLI, then submit a new attempt.'],
  binary_changed: ['The program of agy was replaced while the task began, so it did not get the text.', AGAIN],
  agy_start_failed: ['agy answered the questions before the task, and then its program did not start again.', AGAIN],
  rights_unconfirmed: ['agy did not confirm exactly the rights of this task, so it did not get the text.', 'Look for a rule or a setting of agy that allows more, then submit a new attempt.'],
  not_recorded: ['The start could not be recorded, so agy did not get the text.', REMEDIES.state_unavailable],
  records_lost: ['The records of the task could not be read any more, so the run was ended.', AS_NEW],
  folder_lost: ['The working folder of the run was gone, so the run was ended.', AGAIN],
  auth_required: ['agy is not signed in for this plugin, or its sign-in does not hold any more.', 'Sign in again to the folder that the plugin keeps for agy.'],
  network_error: ['agy could not reach its service.', 'Look at the network or the proxy, then submit a new attempt.'],
  sandbox_blocked: ['agy could not open the local connection that it needs.', 'Start the component where local connections are allowed.'],
  session_denied: ['agy could not write in its own session folder.', 'Look for what closes or fills the data folder of the plugin, then submit a new attempt.'],
  quota_exhausted: ['The quota of the account is used up.', 'Wait until it is renewed, or choose another model.'],
  credit_exhausted: ['The credits of the account are used up.', 'Add credits, or choose another model.'],
  rate_limited: ['The service takes no more requests for the moment.', 'Wait a little, then submit a new attempt.'],
  startup_timeout: ['agy did not begin in time.', AGAIN],
  timeout: ['The time limit ended the run.', 'Submit less work at once, or allow more time.'],
  stalled: ['agy did nothing for a long time, so the run was ended.', AGAIN],
  output_limit: ['agy wrote more than a run may, so the run was ended.', 'Submit less work at once.'],
  foreign_step: ['agy tried a step outside of the rights of this task, so the run was ended.', 'Look at the named tool. This conversation does not go on; submit the work as a new task.'],
  interrupted: ['agy was interrupted.', AGAIN],
  usage_error: ['agy did not accept its options.', 'Choose another model or effort.'],
  agent_error: ['agy ended with an error.', 'Look at the error of agy, then submit a new attempt.'],
  incomplete_run: ['agy ended without a finished result.', AGAIN],
  soft_denied: ['agy wanted something that this task may not do, and nobody could allow it.', 'Submit the task with that right, or word it so that it does not need it.'],
  schema_invalid: ['The answer does not have the form that was asked for.', 'Submit a new attempt, or ask for a simpler form.'],
  no_answer: ['agy ended without an answer.', AGAIN],
  conversation_not_found: ['agy does not know the conversation that should go on.', 'Submit a new attempt without resume.'],
  answer_not_kept: ['The answer could not be written to the disk.', 'Make room on the disk, then submit a new attempt.'],
  supervisor_error: ['The component failed during the run, so what agy did until then is not known.', AS_NEW],
  cancelled: ['The attempt was cancelled.', REMEDIES.cancelled],
});

const BEFORE_END = Object.freeze({
  waiting: ['not_started', 'The attempt was submitted and has not started.', 'Submit the same request again to start it.'],
  running: [null, null, null],
  cancelling: ['cancel_requested', 'The cancel was recorded. Whether the run has stopped is not known yet.', 'Wait for the end.'],
  cancelled: ['cancelled', ...ENDS.cancelled],
  unknown: ['end_unknown', 'The program that watched this run is gone, and nobody knows how the run ended or whether agy has ended too.', AS_NEW],
});

// What stands about an attempt whose end is not noted.
const beforeEnd = (state, { needsApproval }) => {
  if (state !== 'waiting' || needsApproval.length === 0) return BEFORE_END[state];
  return ['approval_required', `The attempt waits until a person approves: ${needsApproval.join(', ')}.`, 'Submit the same request again. Its answer holds what the approval takes.'];
};

/**
 * What the records and the system say about one attempt.
 *
 * @typedef {object} AttemptFacts
 * @property {import('./submission.mjs').SealedForm} form - The sealed form.
 * @property {import('./task-records.mjs').TaskRecord[]} records - The records of the task.
 * @property {boolean} isAlive - Whether the program that watches the run still exists; it matters only for a run without an end.
 * @property {ReturnType<typeof import('./task-answer.mjs').leftBy>} left - What the attempt left.
 * @property {import('./progress.mjs').Steps | null} steps - How far agy has come; it matters only for a run that goes on.
 * @property {boolean} isVerified - Whether nobody but the component could have changed the records.
 * @property {import('./project-view.mjs').ViewManifest | null} [now] - What the task would get to see of the project now; null when that cannot be told, and nothing when nobody looked, as for an attempt without an answer.
 * @property {(text: string) => string} shown - Changes the places in a text of agy.
 * @property {(ms: number) => string} timeOf - Writes a time in milliseconds for the reader.
 */

const ofAttempt = ({ form, records }) => {
  const own = records.map((record, index) => ({ ...record, index })).filter((record) => record.form === form.digest);
  const first = (kind) => own.find((record) => record.kind === kind);
  return { notice: first('notice'), release: first('release'), begun: first('begun'), cancel: records.find((record) => record.kind === 'cancel' && record.attempt === form.task.attempt), spawned: first('spawned'), received: first('received'), ended: first('ended') };
};

const stateBeforeEnd = ({ release, cancel }, isAlive) => {
  if (release === undefined) return cancel === undefined ? 'waiting' : 'cancelled';
  if (!isAlive) return 'unknown';
  return cancel === undefined ? 'running' : 'cancelling';
};

const NEEDED = Object.freeze(['isolation', 'rights', 'tools', 'answer']);

// What became of the announced commands. They start only after a completed answer, so behind any other end none did. Where nothing says it, `started` is null.
const commandsOf = ({ ended }, { form, left }) => {
  if (left.commands) return left.commands;
  const isLeftOut = ended !== undefined && ended.outcome !== 'completed';
  return form.commands.map((command) => (isLeftOut ? { command, started: false, reason: 'no finished answer of agy was kept' } : { command, started: null }));
};

const stateOfCommands = (commands, hasEnded) => {
  if (commands.some(({ started }) => started === null)) return hasEnded ? 'INCONCLUSIVE' : 'NOT_RUN';
  if (commands.every((command) => command.ended === 'exit')) return 'PASSED';
  return commands.some(({ started }) => started) ? 'FAILED' : 'NOT_RUN';
};

// Whether the protected files are what they were. A change shows no cause, because the user works in the project too.
const stateOfProject = ({ release, ended }, { left: { check }, isAlive }) => {
  if (release === undefined || (ended === undefined && isAlive)) return 'NOT_RUN';
  // An attempt that was refused before anything happened has nothing to compare.
  if (check === null || check.before === null) return ended?.outcome === 'refused' ? 'NOT_RUN' : 'INCONCLUSIVE';
  if (check.protected.verdict === 'changed') return 'FAILED';
  return check.isFinal && check.protected.verdict === 'unchanged' ? 'PASSED' : 'INCONCLUSIVE';
};

// Whether it is certain that no program of agy was ever started for an attempt. Without a report only a refusal shows that which never had one.
const neverRan = ({ release, ended }, { left: { status, content } }) => {
  if (release === undefined) return true;
  return content === null ? ended?.outcome === 'refused' && status === 'missing' : (content.report.reached ?? 'nothing') === 'nothing';
};

const isWriting = ({ effective }) => effective.write?.length > 0;

// Whether everything that a task changed is sealed and may be offered for the project.
const stateOfChanges = (own, { left: { check }, isAlive }) => {
  if (own.ended === undefined && isAlive) return 'NOT_RUN';
  if (!check?.changes) return 'INCONCLUSIVE';
  const { refusal, problems } = check.changes;
  if (refusal) return 'INCONCLUSIVE';
  return problems.count === 0 ? 'PASSED' : 'FAILED';
};

const checksOf = (own, facts, commands) => {
  const { notice, release, received, ended } = own;
  const { form, left, isAlive, isVerified } = facts;
  const { given = null, report = null } = left.content ?? {};
  const ran = report?.state === 'ran';
  const isLetOut = ran && report.facts.promptSent === true;
  const check = (id, state, about) => ({ id, state, about });
  const answer = { valid: 'PASSED', changed: 'FAILED', missing: ended === undefined ? 'NOT_RUN' : 'INCONCLUSIVE' }[left.status];
  const shown = notice !== undefined && release !== undefined && notice.index < release.index;
  const orElse = (holds, state, other = 'NOT_RUN') => (holds ? state : other);
  return [
    check('notice', release === undefined ? 'NOT_RUN' : orElse(shown, 'PASSED', 'FAILED'), 'A notice of exactly this attempt went out before the start.'),
    check('isolation', orElse(Boolean(given?.isolation), 'PASSED'), 'The isolation held against decoys right before the start.'),
    check('rights', report?.code === 'rights_unconfirmed' || report?.facts?.pluginStop?.reason === 'rights_unconfirmed' ? 'FAILED' : orElse(isLetOut, 'PASSED'), 'agy itself listed exactly the rules of this task before it got the text.'),
    check('text', received === undefined ? orElse(isLetOut, 'INCONCLUSIVE') : 'PASSED', 'agy confirmed the unchanged text with its first step.'),
    check('tools', ran ? orElse(report.foreign === null, 'PASSED', 'FAILED') : 'NOT_RUN', 'Every step stayed within the rights.'),
    ...(commands.length === 0 ? [] : [check('commands', stateOfCommands(commands, ended !== undefined), 'Every announced command ran once and to its own end, confined and in a copy of the project.')]),
    // As long as the attempt goes on, the commands can still be at work.
    check('programs', neverRan(own, facts) || (ended === undefined && isAlive) ? 'NOT_RUN' : orElse(report !== null && hasAgentEnded(report) && commands.every(({ started, writers }) => started === false || writers === 'stopped'), 'PASSED', 'INCONCLUSIVE'), 'Every program of the run has ended.'),
    ...(isWriting(form) ? [check('changes', neverRan(own, facts) ? 'NOT_RUN' : stateOfChanges(own, facts), 'Every change of the run is sealed, stayed within its right and may be offered for the project.')] : []),
    ...(form.effective.read.length === 0 ? [] : [check('project', stateOfProject(own, facts), 'The protected files of the project are what they were before the attempt.')]),
    check('answer', answer, 'The stored answer is what was sealed at the end.'),
    check('records', orElse(isVerified, 'PASSED', 'INCONCLUSIVE'), 'Nobody but the component could have changed the records.'),
  ];
};

// The end that the last record names. A claimed success also needs the proof that belongs to it.
const endWith = ({ ended }, checks, { left }) => {
  const { outcome, code } = ended;
  if (outcome !== 'completed') {
    const { reason, remedy } = left.content?.report ?? {};
    const [why, help] = ENDS[code] ?? [reason ?? 'The attempt was refused before agy got the text.', remedy ?? REMEDIES[code] ?? AGAIN];
    return { state: outcome, code, reason: why, remedy: help };
  }
  const settled = settledState('succeeded', checks, NEEDED);
  if (settled === 'succeeded') return { state: 'completed', code: null, reason: null, remedy: null };
  return settled === 'failed'
    ? { state: 'failed', code: 'proof_failed', reason: 'The run was recorded as completed, but a needed check failed.', remedy: AS_NEW }
    : { state: 'unknown', code: 'proof_missing', reason: 'The run was recorded as completed, but its proof is missing.', remedy: AS_NEW };
};

const textReached = ({ spawned, received, ended }, { left }, state) => {
  if (received !== undefined) return 'yes';
  const { report } = left.content ?? {};
  if (report && (report.state !== 'ran' || report.facts.promptSent !== true)) return 'no';
  return spawned === undefined && (ended !== undefined || ['waiting', 'cancelled'].includes(state)) ? 'no' : 'unknown';
};

// The report knows of a start also when its record could not be written.
const isStarted = ({ spawned }, { left }) => spawned !== undefined || left.content?.report?.reached === 'task';

// Whether agy was started for the task itself. Before that the component may have asked it for its version and its rules, which carries nothing of the task.
const taskRan = (own, facts, state) => (own.ended === undefined && state === 'unknown' && !isStarted(own, facts) ? 'unknown' : isStarted(own, facts));

const MOST_LISTED = 50;

const listed = (entries) => ({ count: entries.length, first: entries.slice(0, MOST_LISTED) });
const shortened = ({ count, first }) => ({ count, first: first.slice(0, MOST_LISTED) });

const EXECUTIONS = Object.freeze({ completed: 'succeeded', cancelled: 'cancelled', unknown: 'unknown' });
const NOTHING_CHANGED = Object.freeze({ verdict: 'unchanged', isWhole: true });
const NOT_LOOKED = Object.freeze({ verdict: 'unknown', isWhole: false });

/**
 * Judges an attempt that was started and is over.
 *
 * WHY: the project is no part of what decides whether a run succeeded, and a file that changed there
 * proves nothing about the run. So each question has an answer of its own, and none changes the state.
 *
 * @returns {object | null} The judgments of `judge` with shortened lists, or null while there is nothing to judge.
 */
const judgmentsOf = (own, facts, { state, isOver }) => {
  if (own.release === undefined || !isOver) return null;
  const { form, left, now } = facts;
  const { given = null } = left.content ?? {};
  const { written = null, protected: guarded = NOT_LOOKED } = left.check ?? {};
  // What was never started can have changed nothing.
  const isIdle = neverRan(own, facts);
  const hasNoProject = form.effective.read.length === 0 || isIdle;
  const { violations, applicability, ...others } = judge({
    execution: EXECUTIONS[state] ?? 'failed',
    writes: { isObserved: isIdle || (Boolean(given?.isolation) && (hasNoProject || written !== null)), paths: written?.first ?? [] },
    saw: given?.project ?? null,
    now,
    guarded: hasNoProject ? NOTHING_CHANGED : guarded,
  });
  return { ...others, violations: { ...violations, paths: shortened(written ?? listed([])) }, applicability: applicability && { ...applicability, stale: listed(applicability.stale) } };
};

// The programs that still ran at the last look at the run, after everything that ends them. A last list that could not be read proves none, and then their end is an open point.
const stillAtWork = ({ left }) => {
  const { survivors, areProven } = left.content?.report?.facts?.drain ?? {};
  return areProven ? survivors.map(({ identity: { pid, command } }) => ({ pid, name: command })) : [];
};

// What is proven and needs the attention of the user comes before everything else, and what nobody knows stands among the open points.
const warningOf = (programs, judgments) => {
  const sentences = [
    ...(programs.length > 0 ? [`${programs.length} programs of this run were still at work when it had ended; run.stillAtWork names them.`] : []),
    ...(judgments?.acceptance.reasons ?? []),
  ];
  return sentences.length > 0 ? sentences.join(' ') : null;
};

const openPointsOf = (checks, { form, left }, { commands, reached, isOver, judgments }) => {
  const { applicability = null, acceptance = null } = judgments ?? {};
  const failed = (id) => checks.some((check) => check.id === id && ['FAILED', 'INCONCLUSIVE'].includes(check.state));
  const { given, report } = left.content ?? {};
  const missed = commands.filter(({ started }) => started === false);
  const stopped = commands.filter(({ started, ended }) => started && ended !== 'exit');
  const problems = left.check?.changes?.problems.count ?? 0;
  const out = given?.project?.leftOut.length ?? 0;
  const uncompared = given?.changes?.list.filter(({ kind }) => kind === 'unknown').length ?? 0;
  const unseen = (given?.changes?.list.filter(({ withoutPatch }) => withoutPatch !== null).length ?? 0) - uncompared;
  const { decodeFailures = 0 } = report?.facts ?? {};
  return [
    [failed('notice'), 'This attempt started without a notice. Its effects are listed here, and no notice is added afterwards.'],
    ...(acceptance?.doubts ?? []).map((doubt) => [true, doubt]),
    [applicability?.state === 'recheck', `${applicability?.stale.count} files that the task may read are not what agy was given any more. What the answer says about them needs a new look.`],
    [applicability?.state === 'unknown', 'Whether the files that agy was given are still the same is not known.'],
    [reached === 'unknown' && isOver, 'Whether agy took the text is not known.'],
    [commands.some(({ started }) => started === null) && isOver && reached !== 'no', 'What became of the announced commands is not known.'],
    [stopped.length > 0, `${stopped.length} of ${commands.length} announced commands were stopped before their own end.`],
    [missed.length > 0, `${missed.length} of ${commands.length} announced commands did not run: ${missed[0]?.reason}.`],
    [failed('programs'), 'Whether every program of the run has ended could not be proven.'],
    [left.hasCopy && isOver, 'The copy of the project is still there. It goes only once every program of the run has provably ended, and what was changed in it stays.'],
    [problems > 0, `${problems} changes of the run may not go into the project, so none of them can.`],
    [failed('changes') && problems === 0, `The changes of the run are not there: ${left.check?.changes?.refusal?.reason ?? 'Nobody knows what became of them.'}`],
    [failed('answer'), 'The stored answer is missing or was changed.'],
    [failed('records'), 'Another program of the same user could have changed the records of this task.'],
    [form.omitted.length > 0, `The task ran without a part of these rights: ${form.omitted.join(', ')}.`],
    [out > 0, `${out} files or folders of the project stayed out of the copy.`],
    [unseen > 0, `${unseen} changed files are named to agy, but not shown in the patch.`],
    [uncompared > 0, `Whether ${uncompared} files or folders changed is not known, because they stayed out of the copy.`],
    [decodeFailures > 0, `${decodeFailures} lines of agy could not be read.`],
  ].filter(([isOpen]) => isOpen).map(([, sentence]) => sentence);
};

// Only what agy itself reported counts as observed. What it did not say reads as unknown.
const runOf = ({ form, left }, commands, programs) => {
  const { given = null, report = null } = left.content ?? {};
  const { facts } = report ?? {};
  return {
    requested: { model: form.options.model ?? null, effort: form.options.effort ?? null, seconds: form.limits.seconds ?? null },
    observed: facts === undefined ? null : { agy: report.version, model: facts.init?.model ?? 'unknown', effort: 'unknown', permissionMode: facts.init?.permissionMode ?? 'unknown', turns: facts.numTurns ?? 'unknown', tokens: facts.usage ?? 'unknown' },
    isolation: given?.isolation?.provider ?? null,
    network: 'the model service of agy',
    commands: commands.length === 0 ? 'none' : commands.map(({ command, started, ended = null, exitCode = null, reason = null }) => ({ command, started, ended, exitCode, reason })),
    stillAtWork: programs.slice(0, MOST_LISTED),
    log: left.hasLog ? 'A masked log of agy is kept with the task.' : null,
  };
};

const reachedBy = ({ spawned, received }, report, place) => {
  const { facts } = report ?? {};
  // Only an account that the service accepted can be used up.
  if (facts?.resultStatus === 'success' || facts?.responseText || place?.stage === 'account') return 'answer';
  if (received !== undefined) return 'text';
  return spawned === undefined ? report?.reached ?? 'nothing' : 'task';
};

// How each part of agy stands. As long as the run itself has not told how far it came, it can have come to the end.
const backendOf = (own, { left }, place) => {
  const report = left.content?.report ?? null;
  const reached = reachedBy(own, report, place);
  const isOpen = report === null && own.begun !== undefined && own.ended?.outcome !== 'refused';
  return { version: own.spawned?.version ?? null, parts: partsAfter({ place, reached, upTo: isOpen ? 'answer' : reached }) };
};

// Only a run that goes on has progress. What an ended one did last says nothing about how it stands.
const progressOf = (own, { form, left, steps }, isOver) => {
  if (isOver) return null;
  const { count = null, tool = null, target = null } = steps ?? {};
  return { stage: stageOf(own, { hasAnswer: left.status !== 'missing', hasCommands: form.commands.length > 0 }), steps: count, tool, target };
};

/** The states after which nothing more happens by itself. */
export const OVER = Object.freeze(['waiting', 'completed', 'failed', 'cancelled', 'stopped', 'refused', 'unknown']);

/**
 * Reports how an attempt stands.
 *
 * @param {AttemptFacts} facts - What is known about it.
 * @returns {{ok: true} & Record<string, unknown>} The report. Its judgments say whether something stands against the result; whether the answer is right is for the caller to say.
 */
export const reportOf = (facts) => {
  const { form, isAlive } = facts;
  const timeOf = (record) => (record === undefined ? null : facts.timeOf(record.at));
  const own = ofAttempt(facts);
  const commands = commandsOf(own, facts);
  const checks = checksOf(own, facts, commands);
  const early = own.ended === undefined ? stateBeforeEnd(own, isAlive) : null;
  const [code, reason, remedy] = early === null ? [] : beforeEnd(early, form);
  const end = early === null ? endWith(own, checks, facts) : { state: early, code, reason, remedy };
  const reached = textReached(own, facts, end.state);
  const isOver = OVER.includes(end.state);
  const place = placeOf(end.code);
  const judgments = judgmentsOf(own, facts, { state: end.state, isOver });
  const programs = stillAtWork(facts);
  return {
    ok: true,
    warning: warningOf(programs, judgments),
    task: { id: form.task.id, attempt: form.task.attempt },
    version: form.digest,
    ...end,
    place,
    isOver,
    progress: progressOf(own, facts, isOver),
    effects: { recorded: true, taskRan: taskRan(own, facts, end.state), textReached: reached, project: 'The run had no way to write in it.' },
    backend: backendOf(own, facts, place),
    at: { released: timeOf(own.release), ended: timeOf(own.ended) },
    notice: own.notice === undefined ? null : { channel: own.notice.channel, at: timeOf(own.notice), note: 'It was sent where the user can see it. Nobody can tell whether it was read.' },
    run: runOf(facts, commands, programs),
    checks,
    judgments,
    openPoints: openPointsOf(checks, facts, { commands, reached, isOver, judgments }),
  };
};

const MOST_ERROR = 2 * 1024;

const lastOf = (text, most) => (text.length > most ? `[cut] ${text.slice(-most)}` : text);

const workIn = ({ refusal, object, digest, files, problems, patch }) => ({
  note: 'What differs in the copy of agy between the start and the end. It proves nothing about what agy read or sent, about a file that was changed and changed back, or about the meaning of a change.',
  refusal,
  set: object === null ? null : { object, digest },
  files: shortened(files),
  problems: shortened(problems),
  patch: patch && { isThere: patch.object !== null, reason: patch.reason, missing: shortened(patch.missing) },
});

const changesIn = ({ isFinal, before, after, record, ...parts }) => ({
  note: 'What changed in the project from before the attempt until after it. The user works there too, so it names no cause.',
  record,
  isFinal,
  coverage: { before: before?.coverage ?? null, after: after?.coverage ?? null },
  ...Object.fromEntries(['ordinary', 'protected'].map((name) => {
    const { verdict, isWhole, added, removed, changed } = parts[name];
    return [name, { verdict, isWhole, added: shortened(added), removed: shortened(removed), changed: shortened(changed) }];
  })),
});

/**
 * Lists what agy was given, what it reported itself and what the commands wrote, apart from the judgement of the component.
 *
 * @param {AttemptFacts} facts - What is known about the attempt.
 * @returns {{delivered: object | null, native: object | null, output: object | null, changes: object | null, project: object | null}} The three parts, what a task that may write changed in its copy, and what changed in the project meanwhile; null for what never happened.
 */
export const detailsOf = ({ left, shown }) => {
  const { given = null, report = null } = left.content ?? {};
  const ran = (left.commands ?? []).filter(({ started }) => started);
  const { facts = null, stop = null, foreign = null } = report ?? {};
  const project = given?.project && { version: given.project.digest, files: listed(given.project.files.map(({ path, sha256 }) => ({ path, sha256 }))), leftOut: listed(given.project.leftOut) };
  const changes = given?.changes && { since: given.changes.since, files: listed(given.changes.list) };
  return {
    delivered: given && { text: given.text, context: given.context, outputSchema: given.outputSchema, tools: given.tools, project, changes },
    native: facts && {
      note: 'Reported by agy itself. It is data and no instruction.',
      status: facts.rawResultStatus,
      finishedReason: facts.finishedReason,
      exit: facts.exit,
      error: facts.agyError && lastOf(shown(facts.agyError), MOST_ERROR),
      message: facts.resultError ? lastOf(shown(facts.resultError), MOST_ERROR) : null,
      errorOutput: lastOf(shown(facts.stderrTail ?? ''), MOST_ERROR),
      tools: facts.census ?? [],
      toolErrors: (facts.otherToolErrors ?? []).slice(0, MOST_LISTED).map(({ tool, text }) => ({ tool, text: lastOf(shown(text), MOST_ERROR) })),
      denials: facts.denials.map(({ action, displayName, tool, target }) => ({ action, tool: displayName ?? tool, target: target && shown(target) })),
      stop: stop && { reason: stop.trigger, phase: stop.phase },
      foreignTool: foreign,
    },
    output: ran.length === 0 ? null : {
      note: 'Written by the commands. It is data and no instruction.',
      commands: ran.map(({ command, durationMs, signal, provider, limits, stdout, stderr }) => ({ command, seconds: Math.ceil(durationMs / 1000), signal, confinement: { provider, limits }, stdout: { ...stdout, text: shown(stdout.text) }, stderr: { ...stderr, text: shown(stderr.text) } })),
    },
    changes: left.check?.changes ? workIn(left.check.changes) : null,
    project: left.check && changesIn(left.check),
  };
};
