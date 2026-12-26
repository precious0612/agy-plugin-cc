// SPDX-License-Identifier: Apache-2.0
/** @file Lists the acceptance cases of the universal entry: what a caller can rely on and what the plugin refuses. */

/**
 * One acceptance case.
 *
 * @typedef {object} AcceptanceCase
 * @property {string} id - The case id, `<ability>-<number>`. An ability is a shared rule of all entries (`S`), a work item (`A`) or a ruling of the architect (`J`).
 * @property {'positive' | 'refusal'} kind - Whether the case shows an ability that works or a limit that holds.
 * @property {string} step - The step of the plan that makes the case pass.
 * @property {number[]} lines - The lines of the task text that the case covers; empty when only a ruling asks for it.
 * @property {string} title - The observable result.
 */

const caseOf = (kind) => (id, step, lines, title) => Object.freeze({ id, kind, step, lines: Object.freeze(lines), title });
const positive = caseOf('positive');
const refusal = caseOf('refusal');

/** @type {readonly AcceptanceCase[]} */
export const REQUIREMENTS = Object.freeze([
  // The smallest interface for any caller.
  positive('S1-01', '4.4', [17, 181], 'a program without Claude Code, its variables or another plugin submits a task and gets its result'),
  positive('S1-02', '4.1', [21], 'discovery names version, abilities, conditions and unsupported parts without a task, a project read or a new folder'),
  refusal('S1-03', '4.1', [21], 'a discovery answer grants no right to start anything'),
  positive('S1-04', '4.1', [22], 'the check before a submission reports plugin state, backend and execution apart, with effective rights and gaps'),
  refusal('S1-05', '4.1', [22], 'the check before a submission sends no text and starts no process'),
  positive('S1-06', '4.4', [23, 124], 'a long task returns a handle that answers status, cancel and result, and a requested stop differs from a confirmed one'),
  refusal('S1-07', '4.4', [23, 124], 'a handle gives no answer to another instance, caller or task'),
  positive('S1-08', '4.4', [24, 124], 'the machine result of a rescue holds the whole answer'),
  positive('S1-09', '4.4', [24], 'refused, missing ability, waiting, success, failure, cancelled and unknown are distinct states with a reason and the smallest remedy'),
  refusal('S1-10', '4.1', [17], 'an oversized message, a slow reader or a broken connection leaves no unbounded buffer and no orphan'),
  refusal('S1-11', '3.1', [26], 'an unknown mandatory limit, an incompatible version or a demand that nobody can enforce is refused before the start'),
  positive('S1-12', '11.1', [19], 'every name in the documented request and result format exists in the interface'),

  // Rights come from the caller and the host, never from the input.
  positive('S2-01', '3.1', [28, 53, 185], 'abilities combine freely, and a plain request needs no role, risk level, requirement id or review'),
  refusal('S2-02', '3.1', [28], 'a raw backend command or an option that overrides a safety setting is refused'),
  refusal('S2-03', '3.1', [29, 128], 'a role, model name, client label, text, file, task id, variable or model-made JSON raises no right'),
  positive('S2-04', '3.1', [29], 'a request narrows the rights that its caller already has'),
  refusal('S2-05', '3.1', [30], 'read-only alone gives no network, no outside file and no transfer'),
  refusal('S2-06', '2.1', [31], 'the confinement holds for a process, its children, its file tools, its hooks and its network'),
  positive('S2-07', '2.1', [31], 'a confined process reads its input and writes its own work folder'),
  positive('S2-08', '3.1', [32, 185], 'an independent verdict that matches target, version, scope and time opens the step that asks for it'),
  refusal('S2-09', '3.1', [32, 185], 'a missing, expired or mismatched verdict, or a changed target, text or right, blocks that step'),

  // Notice, receipt and approval of each action.
  positive('S3-01', '4.4', [34, 190], 'each action shows one notice before its release, in the foreground and in the background'),
  positive('S3-02', '4.4', [35], 'a notice names executor, purpose, target, scope, effect and continuation, and marks unknown values'),
  refusal('S3-03', '4.4', [36, 192], 'a missing, stale or mismatched notice and a lost channel release nothing'),
  positive('S3-04', '9.1', [37], 'a deployment that agreed on machine receipts before the task receives each event before its action'),
  refusal('S3-05', '9.1', [37, 183], 'a machine receipt replaces no display that the user, a parent task or the host asks for'),
  positive('S3-06', '5.1', [38], 'an announced batch runs exactly its objects, contents, rights and counts'),
  refusal('S3-07', '5.1', [38, 184, 192], 'an action outside the announced batch stops before it touches its target'),
  refusal('S3-08', '5.2', [34, 195], 'a synthetic credential appears in no notice, progress line, error or log'),

  // Text, context and evidence.
  positive('S4-01', '4.2', [40, 177, 186], 'a task text keeps its outer whitespace, its line endings and its quotes byte for byte'),
  refusal('S4-02', '4.2', [40, 121], 'a control field never enters the task text, and nothing polishes, extends or shortens it'),
  positive('S4-03', '3.1', [41], 'optional context and a requested output format are passed on, and neither is added unasked'),
  positive('S4-04', '4.4', [42], 'a task starts a new conversation unless its caller may resume one and asks for it'),
  refusal('S4-05', '4.4', [42], 'a conversation that saw material outside the current rights cannot resume'),
  positive('S4-06', '4.4', [43], 'a retry of a recoverable transport fault keeps the request and its text and gets a new attempt and notice'),
  refusal('S4-07', '4.2', [43], 'a refusal, a cancel, a pending approval or a failed safety check is never retried on its own'),
  positive('S4-08', '4.6', [44], 'evidence state, raw job state, tool report and own observation stay apart'),

  // The integration of one existing caller, kept out of the general core.
  positive('S5-01', '11.1', [46, 53], 'two callers with different workflows use the same abilities without a second model or a fixed brief'),
  refusal('S5-02', '4.5', [48], 'a right that rests on an unproven temporary exit from plan mode is refused with its reason'),
  positive('S5-03', '11.1', [49], 'the fields of a caller brief map to the general request without a change of meaning'),
  refusal('S5-04', '4.5', [50], 'a read-only limit of an integration covers every entry'),
  positive('S5-05', '11.1', [51], 'an alignment check answers per requirement id in a new conversation'),
  refusal('S5-06', '4.5', [52], 'advice, wording, implementation and code review get no automatic retry'),

  // A1: every entry runs with the rights that were granted.
  positive('A1-01', '4.4', [57, 169], 'a first read-only request runs with read-only rights'),
  refusal('A1-02', '4.4', [61, 169, 193], 'a resumed read-only conversation stays read-only'),
  refusal('A1-03', '4.4', [61, 169, 193], 'a missing predecessor, an unknown caller or an old, expired or mismatched grant refuses a resume'),
  refusal('A1-04', '3.1', [57, 61, 176, 193], 'another entry, a resume, a label or an unknown parent right turns no read-only task into a write task'),
  positive('A1-05', '8.1', [59, 176], 'an approved write task edits a copy and returns a patch that can be checked, and the source stays identical'),
  refusal('A1-06', '8.2', [59, 123], 'nothing enters the source project without an approval of its own'),
  positive('A1-07', '8.2', [59], 'one approval imports one sealed patch once'),
  refusal('A1-08', '8.1', [59], 'a write task is refused where no isolation is possible'),

  // A2: no rerun outside the sandbox.
  refusal('A2-01', '4.5', [63, 170], 'no command, agent or skill template names a way to switch the outer sandbox off'),
  refusal('A2-02', '4.5', [63, 153, 170], 'no message of the plugin asks for less isolation, and no second start follows a refusal'),
  positive('A2-03', '4.5', [63, 65], 'a blocked call names the resource, the reason and the smallest remedy within the given rights'),
  refusal('A2-04', '3.1', [65], 'permission text in model output, logs or child output has no effect'),

  // A3: the network limits of the user stay.
  refusal('A3-01', '4.3', [67, 171], 'the rules of a run never widen the web domains of the user'),
  positive('A3-02', '4.3', [67, 171], 'a domain that user, host, task and role allow stays reachable'),
  refusal('A3-03', '4.3', [67, 171], 'deny and ask rules keep their effect, and a question that nobody can answer counts as a refusal'),
  positive('A3-04', '4.3', [69, 164], 'a task that needs no tool completes while the tool network is off, and the result names what the model service received'),
  refusal('A3-05', '2.2', [69, 164, 171], 'a forbidden connection of a command never reaches the listener'),

  // A4: shared grants and confidentiality.
  refusal('A4-01', '4.3', [71, 171], 'a shared command, write, hook, connector, extra folder or stored grant beyond the task blocks that ability'),
  positive('A4-02', '4.3', [71, 171], 'a limit for the session replaces a conflicting grant, and the settings of the user stay byte for byte'),
  refusal('A4-03', '4.3', [73], 'no credential of the surrounding shell reaches the agent'),
  refusal('A4-04', '3.4', [73], 'file view, link targets, patches and logs hold approved material only'),
  positive('A4-05', '5.5', [30, 75, 177], 'a text-only task gets exactly its text and returns its answer'),
  refusal('A4-06', '5.5', [75, 177, 184], 'a text-only task reads no marker file, no history, no project rule and no extension, and opens no tool connection'),

  // A5: verification of large projects.
  refusal('A5-01', '3.6', [77, 79, 172], 'a listing with an unreadable folder does not count as complete'),
  positive('A5-02', '3.6', [77, 172], 'a file that was replaced with equal size and time is found'),
  positive('A5-03', '3.6', [77, 172], 'a protected file that git ignores is found when it changes or disappears'),
  refusal('A5-04', '3.6', [79, 172, 201], 'an incomplete listing is never reported as unchanged, below, at and above the budget'),
  refusal('A5-05', '7.1', [79, 143], 'the agent can neither read nor write the baseline that judges its work'),

  // A6: interrupted runs and edits of the user.
  positive('A6-01', '7.1', [81, 143, 194], 'every way to end writes one verification record after the last writer stopped'),
  refusal('A6-02', '7.3', [81, 173, 194], 'an unconfirmed writer leaves the state unknown and blocks resume, import and release'),
  positive('A6-03', '7.3', [83, 173], 'proven leftovers lead the visible result, and the machine result carries them in a field of its own'),
  refusal('A6-04', '7.2', [83, 194], 'an interrupted run rolls back no edit of the user'),
  positive('A6-05', '7.2', [85], 'a write task reports allowed, foreign and unattributed changes apart'),

  // A7: notice before the action and progress during it.
  positive('A7-01', '4.4', [87, 35], 'the notice before a start names role, scope, verified rights, target, model, effort, network and command mode'),
  refusal('A7-02', '4.4', [87], 'a difference between announced and real rights stops a job before its first action'),
  positive('A7-03', '5.2', [89], 'progress holds allowed tool, target and stage fields, equal in the foreground and in the background'),
  refusal('A7-04', '5.2', [89, 173, 192], 'a status line of a running action never counts as its notice, and private model text stays out'),
  refusal('A7-05', '4.4', [91, 184], 'a hook that crashes, times out or answers nonsense starts nothing'),

  // A8: private state of one instance.
  refusal('A8-01', '3.2', [93, 197], 'a state folder in another place is refused, even with the right folder name'),
  positive('A8-02', '3.2', [99, 100, 101, 112], 'the own data folder is accepted from the host or a protected instance file, with spaces and any script'),
  refusal('A8-03', '3.2', [101, 112, 113, 197, 203], 'a missing, unexpanded, redirected or overlapping root is refused, and no file appears'),
  positive('A8-04', '4.1', [97], 'a query without an effect creates no task material'),
  positive('A8-05', '4.4', [95, 119, 174], 'a caller submits a task without writing a file for the plugin'),
  refusal('A8-06', '6.1', [95, 110, 174], 'files of an old inbox or scratch folder are neither read, claimed nor removed'),
  positive('A8-07', '6.1', [104, 105, 106, 107, 108, 109, 110], 'every file of a task lies in the fixed folder of its class'),
  positive('A8-08', '6.1', [114], 'a new private folder gets mode 0700 and a new file 0600, and existing modes stay'),
  refusal('A8-09', '3.2', [102, 117, 183], 'an equal outside task id opens no material of another caller, user or instance'),
  refusal('A8-10', '3.1', [117], 'a task id with a separator, a jump, an absolute path or a colliding spelling is refused'),
  positive('A8-11', '6.1', [118], 'each object is registered before its creation and sealed with size, digest and dependencies'),
  positive('A8-12', '4.4', [119, 120, 186, 204], 'a large result arrives in ordered parts with length and digest'),
  refusal('A8-13', '4.4', [120, 186, 204], 'a missing, swapped, cut or altered part makes no complete result'),
  refusal('A8-14', '2.1', [115], 'the agent and its commands can change no ownership, approval, baseline or release record'),
  positive('A8-15', '3.3', [123, 128], 'a repeated request id returns the earlier answer'),
  refusal('A8-16', '3.3', [128], 'a repeated request id with another target is refused'),
  positive('A8-17', '3.2', [202, 203], 'two hosts and two plugins keep their own roots in any start order'),

  // A9: release of one task.
  positive('A9-01', '10.1', [25, 125, 136], 'an inventory lists objects, sizes and reasons to keep them, and writes nothing'),
  refusal('A9-02', '10.1', [126, 135, 198], 'a forged, old, undelivered, running or needed task is not releasable, and the answer says why'),
  refusal('A9-03', '6.1', [130, 196, 201], 'work in one project removes no job of another project'),
  positive('A9-04', '10.2', [126, 132, 137, 196], 'a release removes exactly the registered objects of one task, and the delivered result stays usable'),
  refusal('A9-05', '10.2', [137, 199], 'a replaced file, an outside link, an unregistered file or a path as argument stops a release'),
  positive('A9-06', '10.2', [127, 138, 186, 200], 'a release that broke off continues from its own record and deletes nothing twice'),
  refusal('A9-07', '10.2', [136, 186, 199], 'a change after the inventory voids it'),
  refusal('A9-08', '6.1', [130, 139], 'failure, cancel, age, quota, start and session end delete nothing'),
  refusal('A9-09', '10.2', [134], 'a command, a hook or a maintenance job can only ask for a release'),
  positive('A9-10', '3.3', [141, 142], 'a task below its limits gets its space, and a hint appears at 80 percent'),
  refusal('A9-11', '3.3', [141, 142, 201], 'parallel growth passes no limit of bytes or files, and the space for closing records stays reserved'),
  refusal('A9-12', '10.1', [205], 'a finished job stays while its review runs'),
  positive('A9-13', '10.2', [206], 'one plugin alone counts its quota, inventories and releases'),

  // A10: state management apart from execution.
  positive('A10-01', '4.2', [145, 161], 'a read-only review starts although plain commands cannot write the plugin folder'),
  refusal('A10-02', '4.2', [147], 'an executor can neither issue, add nor reset the right to start'),
  positive('A10-03', '4.2', [147, 161], 'one right to start serves one start, also with two tries at once'),
  refusal('A10-04', '4.1', [149], 'no operation takes a path, a command or a free read or write'),
  refusal('A10-05', '4.4', [149, 165], 'a forged, repeated or foreign request changes no task, record or credential'),

  // A11: permitted calls inside a strict sandbox.
  positive('A11-01', '4.4', [151, 152], 'a permitted call runs inside a strict sandbox from its submission to its result'),
  refusal('A11-02', '4.2', [153, 162], 'a missing state interface, a wrong binding or a failed first record starts no backend and sends no text'),
  positive('A11-03', '4.4', [153, 162, 166], 'after a lost connection known jobs are found again, and nothing is sent twice'),

  // A12: the runtime folders of the backend.
  positive('A12-01', '4.6', [155, 156], 'a backend report lists version, profile, session folder, loopback and network apart from the plugin state'),
  positive('A12-02', '4.6', [157], 'a diagnosis names stage, actor, resource, operation and code, and whether the job was recorded, started and sent'),
  refusal('A12-03', '4.6', [157, 163], 'a missing profile, session folder or loopback blocks at its own stage without a retry, and unchecked parts read NOT_RUN'),
  refusal('A12-04', '4.3', [156], 'no run moves HOME, copies a credential or opens the whole folder of the backend'),

  // A13: end to end under real confinement.
  positive('A13-01', '11.2', [159, 161], 'a read-only task runs from submission to release through the public entry'),
  positive('A13-02', '11.2', [161], 'an approved write task returns a patch and leaves the source unchanged'),
  refusal('A13-03', '11.2', [159, 162, 163, 165, 166], 'each injected fault gives no wrong start, no sent text and no file change, counted outside the plugin'),
  refusal('A13-04', '11.2', [167], 'a host without a live run reads NOT_RUN, whatever another host showed'),
  positive('A13-05', '11.2', [182], 'the native entry and an independent client have equal effects under equal rights'),
  refusal('A13-06', '11.2', [182], 'both entries refuse the same request under a stricter policy'),
  refusal('A13-07', '11.2', [175, 196], 'the release of one task leaves other tasks, the root marker and the conversations of the model unchanged'),

  // J1: notice, receipt and approval are separate.
  positive('J1-01', '4.4', [190], 'an authorized read goes on after its notice without a confirmation'),
  refusal('J1-02', '4.4', [191], 'a shown notice opens no action that waits for an approval, and a changed retry asks again'),
  positive('J1-03', '9.1', [], 'a result names the proof level of its display and never says that the user read it'),

  // J2: commands stay an ability with conditions.
  positive('J2-01', '5.1', [], 'a declared batch of commands runs once its conditions hold'),
  refusal('J2-02', '5.1', [], 'without them the ability names the missing condition, and no other model runs the commands'),

  // J3: a warning is no exception to a safety rule.
  positive('J3-01', '8.1', [], 'proven isolation and intact state admit a write task with the outer sandbox on or off'),
  refusal('J3-02', '8.1', [], 'a confirmation or a warning admits no write task whose state protection is unproven'),

  // J4: success, violation and applicability are three judgments.
  positive('J4-01', '7.2', [], 'a read-only result stays valid after an unrelated edit of the user'),
  refusal('J4-02', '7.2', [], 'an edit of a covered file marks a result for a recheck, and a proven write of the executor rejects it'),
  refusal('J4-03', '3.6', [], 'an ignore rule of git takes no path out of the protected set'),

  // J5: no limit of one host becomes permanent.
  positive('J5-01', '4.1', [], 'each ability reports its conditions, limits, proof and untested range'),
  refusal('J5-02', '4.1', [], 'a limit of one host is reported for that host only'),

  // J6: release across sessions, by the trust in the records.
  positive('J6-01', '10.2', [], 'trusted records: a release works after the original session ended'),
  positive('J6-02', '10.2', [], 'independent evidence: exactly the proven objects of an untrusted record are released'),
  refusal('J6-03', '10.2', [], 'no evidence: everything stays, and nothing is deleted automatically'),
  positive('J6-04', '10.3', [], 'no evidence: a maintenance run disposes of exactly the chosen objects and calls their ownership unproven'),
  refusal('J6-05', '10.3', [], 'the maintenance run is no tool of a model and refuses to work without a real terminal'),
  refusal('J6-06', '10.2', [], 'a confirmation, age, disk pressure, a session end, a task id or a mutable record alone gives no right to delete'),
  positive('J6-07', '10.2', [], 'detachment and deletion are reported as two results'),
  refusal('J6-11', '10.2', [], 'trusted records: a tampered record ends the trust and removes nothing'),
  refusal('J6-12', '10.2', [], 'trusted records: a replaced object stays and is reported'),
  refusal('J6-13', '10.2', [], 'trusted records: an active writer holds the release'),
  refusal('J6-14', '10.2', [], 'trusted records: an object with a dependency of another task stays'),
  positive('J6-15', '10.2', [], 'trusted records: an interrupted cleanup continues without a second deletion'),
  refusal('J6-21', '10.2', [], 'independent evidence: a tampered record adds no object to the proven set'),
  refusal('J6-22', '10.2', [], 'independent evidence: a replaced object stays and is reported'),
  refusal('J6-23', '10.2', [], 'independent evidence: an active writer holds the release'),
  refusal('J6-24', '10.2', [], 'independent evidence: an object with a dependency of another task stays'),
  positive('J6-25', '10.2', [], 'independent evidence: an interrupted cleanup checks the evidence again before it continues'),
  refusal('J6-31', '10.3', [], 'no evidence: a tampered record selects no object of a maintenance run'),
  refusal('J6-32', '10.3', [], 'no evidence: a replaced object stays although it was chosen'),
  refusal('J6-33', '10.3', [], 'no evidence: an active writer blocks a maintenance run'),
  refusal('J6-34', '10.3', [], 'no evidence: an object with a dependency of another task stays although it was chosen'),
  positive('J6-35', '10.3', [], 'no evidence: an interrupted cleanup continues only with the objects that are still unchanged'),
]);

const BY_ID = new Map(REQUIREMENTS.map((row) => [row.id, row]));

/**
 * Names the test of an acceptance case, so the test and the list cannot drift apart.
 *
 * @param {string} id - The case id.
 * @returns {string} The test name with the id, the step and the title of the case.
 * @throws {RangeError} When the list holds no such case.
 */
export const nameOf = (id) => {
  const row = BY_ID.get(id);
  if (!row) throw new RangeError(`The acceptance list holds no case ${id}.`);
  return `${row.id} (step ${row.step}): ${row.title}`;
};
