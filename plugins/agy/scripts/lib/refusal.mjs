// SPDX-License-Identifier: Apache-2.0
/** @file Defines the one form in which the core refuses, and the closed list of codes that a caller can rely on. */

/** Every code of a refusal, with the smallest thing that would remove it. */
export const REMEDIES = Object.freeze({
  invalid_request: 'Correct the named field and submit again.',
  unsupported_protocol: 'Use a protocol version that this installation names.',
  unsupported_option: 'Use an option and a value that this installation names.',
  instance_unbound: 'Start this installation through its host, or with a complete instance file; no other folder is tried.',
  instance_mismatch: 'Use the data folder that belongs to exactly this installation.',
  state_unavailable: 'Let the component write its own data folder, then try again; no other folder is tried.',
  confinement_unavailable: 'Use a system on which the confinement can be proven.',
  capability_unavailable: 'Submit without this ability, or enable it where the installation names its conditions.',
  right_not_granted: 'Ask for less, or have the owner of the named limit grant more.',
  limit_unknown: 'Supply every limit completely and in the accepted form; a missing limit never counts as no limit.',
  agy_missing: 'Install the Antigravity CLI, or name its file in the installation.',
  agy_start_failed: 'Submit a new attempt.',
  agy_folder_unavailable: 'Let the component write the folder of agy in its data folder, then submit a new attempt.',
  sign_in_needed: 'Sign in once to the folder that the plugin keeps for agy.',
  proxy_unusable: 'Use a proxy that needs no password and that agy can reach.',
  plan_mode:'Switch the host to a mode that allows changes, or submit work that changes nothing.',
  resume_unavailable: 'Start a new conversation.',
  resume_widens: 'Ask for no more than the earlier task had, or start a new conversation.',
  resume_outdated: 'Resume without naming fewer rights, or start a new conversation with the material that is still allowed.',
  quota_exceeded: 'Release finished work that nobody needs any more, or have the owner of the installation raise the limit; nothing is deleted to make room.',
  request_conflict: 'Submit other work as the next attempt of this task, or as a task of its own.',
  task_unknown: 'Ask for the status without an id to see the tasks that are known here.',
  task_busy: 'Wait for its end or cancel it. When nobody knows how it ended, submit the work as a new task.',
  already_answered: 'Read that result, or submit the request as a new task to ask again.',
  record_conflict: 'Look at the task again; something else happened to it first.',
  object_unproven: 'Keep the material and look at it; it cannot be counted or sealed as it is.',
  view_unavailable: 'Correct what the reason names, or approve other files.',
  view_incomplete: 'Take the view without this demand to see what is missing, then make it readable or known to git, or approve other files.',
  view_too_large: 'Approve fewer files or folders, or have the owner of the installation raise the limit.',
  source_unsettled: 'Wait until nothing writes in the approved files any more, then try again.',
  changes_too_large: 'Let the run leave fewer files, or have the owner of the installation raise the limit.',
  changes_unimportable: 'Look at the named problems, and let a new run stay within its rights.',
  changeset_altered: 'Seal the changes again and approve them anew.',
  project_moved: 'Keep the newer work in the project, and let a new run start from it.',
  import_unsupported: 'Correct what the reason names, or take the changes over by hand.',
  import_stopped: 'Look at the named files, then import the same changes again to finish, or import the way back.',
  request_changed: 'Submit the request again.',
  approval_required: 'Approve exactly this prepared request.',
  notice_missing: 'Announce exactly this action, then start it.',
  already_released: 'Submit a new attempt.',
  start_expired: 'Submit a new attempt; the right to start holds for a moment only.',
  start_failed: 'Look at the reason, then submit a new attempt.',
  cancelled: 'Submit a new attempt.',
  state_integrity_unproven: 'Start new work; the records of this one cannot be trusted.',
  precondition_missing: 'Supply the independent verdict that the installation asks for.',
  precondition_untrusted: 'Supply a verdict that is signed by a key of the installation.',
  precondition_expired: 'Supply a verdict that is valid now.',
  precondition_mismatch: 'Supply a verdict on exactly this target, content and scope.',
  precondition_failed: 'Settle the findings of the verdict first.',
});

/**
 * A refusal: nothing was started, and nothing was changed.
 *
 * @typedef {object} Refusal
 * @property {false} ok - Marks the refusal.
 * @property {keyof typeof REMEDIES} code - The stable code.
 * @property {string} reason - What exactly was refused, without any text of the task.
 * @property {string} remedy - The smallest thing that would remove the refusal.
 */

/**
 * Builds a refusal.
 *
 * @param {keyof typeof REMEDIES} code - The code.
 * @param {string} reason - What exactly was refused.
 * @param {string} [remedy] - A remedy for exactly this reason, where the one of the code would not help.
 * @returns {Refusal} The refusal.
 */
export const refuse = (code, reason, remedy = REMEDIES[code]) => ({ ok: false, code, reason, remedy });

/** An error that ends a longer piece of work with a refusal. */
export class Refused extends Error {
  /**
   * Creates the error.
   *
   * @param {Refusal} refusal - The refusal.
   */
  constructor(refusal) {
    super(refusal.reason);
    /** The refusal that the caller of the work gets. */
    this.refusal = refusal;
  }
}

/**
 * Ends a longer piece of work with a refusal, from wherever it is.
 *
 * @param {Parameters<typeof refuse>} refusal - The parts of the refusal.
 * @returns {never} It always throws.
 * @throws {Refused} With the refusal.
 */
export const stop = (...refusal) => {
  throw new Refused(refuse(...refusal));
};
