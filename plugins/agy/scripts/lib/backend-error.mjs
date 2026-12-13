// SPDX-License-Identifier: Apache-2.0
/** @file Defines the typed failure that the backend boundary raises before agy starts. */

/**
 * A failure of the backend boundary before agy starts, with the failure class it implies.
 */
export class AdapterError extends Error {
  /**
   * Creates the error.
   *
   * @param {string} failureClass - The failure class, such as `capability_missing` or `inherited_config_conflict`.
   * @param {string} message - The plugin text that explains the failure.
   */
  constructor(failureClass, message) {
    super(message);
    /** The failure class that the outcome records. */
    this.failureClass = failureClass;
  }
}
