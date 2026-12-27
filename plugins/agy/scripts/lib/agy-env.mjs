// SPDX-License-Identifier: Apache-2.0
/** @file Builds the environment that every agy process receives, without effects. */

/** The variable that marks a process as part of a delegated agy run. */
export const DELEGATION_MARKER = 'AGYCC_DELEGATED';

const UPDATE_HOLD_VARIABLE = 'AGY_CLI_DISABLE_AUTO_UPDATE';

// WHY: the terminal sandbox cannot read a shell outside the system folders, so these lead the PATH of such a task.
const SYSTEM_PATH = Object.freeze(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);

// WHY: Windows environments can spell the variable `Path`, and the sandbox PATH must replace that spelling, not add a second one.
const pathOf = (env) => (env.PATH === undefined && 'Path' in env ? 'Path' : 'PATH');

/**
 * Builds the environment of a run from the one of the supervisor.
 *
 * The marker shows an agy that loads this plugin again that it runs for this plugin already. A run in
 * agy's own sandbox gets the system folders first on its PATH outside native Windows.
 *
 * @param {Record<string, string | undefined>} parentEnv - The environment of the supervisor.
 * @param {{platform?: string, sandbox?: boolean}} [options] - The operating system platform, and whether agy runs with `--sandbox`.
 * @returns {Record<string, string | undefined>} A new environment.
 */
export const agyEnv = (parentEnv, { platform, sandbox = false } = {}) => {
  const key = pathOf(parentEnv);
  const inherited = parentEnv[key];
  return {
    ...parentEnv,
    [DELEGATION_MARKER]: '1',
    ...(sandbox && platform !== 'win32' ? { [key]: [...SYSTEM_PATH, ...(inherited ? [inherited] : [])].join(':') } : {}),
  };
};

/**
 * Builds the environment of a local agy probe, such as `agy --version`.
 *
 * A probe also holds the background self-update, so the binary that the probe reports stays the
 * binary that the run starts.
 *
 * @param {Record<string, string | undefined>} parentEnv - The environment of the caller.
 * @returns {Record<string, string | undefined>} A new environment with the marker and the update hold.
 */
export const agyProbeEnv = (parentEnv) => ({ ...agyEnv(parentEnv), [UPDATE_HOLD_VARIABLE]: 'true' });
