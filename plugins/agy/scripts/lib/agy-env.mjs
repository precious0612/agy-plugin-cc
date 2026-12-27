// SPDX-License-Identifier: Apache-2.0
/** @file Builds the environment of agy from a list of allowed names, so that nothing else of the surrounding shell reaches it. */

/** The variable that marks a process as part of a run of this plugin. */
export const DELEGATION_MARKER = 'AGYCC_DELEGATED';

const TAKEN_OVER = Object.freeze(['HOME', 'USER', 'LOGNAME']);
const PROXIES = Object.freeze(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']);

const FIXED = Object.freeze({
  // WHY: the plugin reads the messages of agy, which can follow the language of the user.
  LANG: 'en_US.UTF-8',
  TERM: 'dumb',
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  [DELEGATION_MARKER]: '1',
  // The program that was examined stays the one that runs.
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  // WHY: the sign-in of this plugin lies in its own file, and the Keychain with everything else in it stays closed.
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
});

/**
 * Finds the proxy variables whose address holds a user name or a password.
 *
 * @param {Record<string, string | undefined>} env - The surrounding environment.
 * @returns {string[]} The names of the variables.
 */
export const proxiesWithPassword = (env) =>
  // WHY: an address can come without its scheme, and then a parser takes the user name for one. Nothing but a user name or a password brings this sign into a proxy address.
  PROXIES.filter((name) => env[name]?.includes('@'));

const THIS_MACHINE = Object.freeze(['localhost', '127.0.0.1', '[::1]']);

const isInReach = (value) => {
  const address = URL.parse(value.includes('://') ? value : `http://${value}`);
  if (address === null) return false;
  return THIS_MACHINE.includes(address.hostname) || address.port === '443' || (address.port === '' && address.protocol === 'https:');
};

/**
 * Finds the proxy variables whose address the confinement of macOS does not open: it opens port 443 of any host and every port of this machine.
 *
 * @param {Record<string, string | undefined>} env - The surrounding environment.
 * @returns {string[]} The names of the variables.
 */
export const proxiesOutOfReach = (env) => PROXIES.filter((name) => !name.toUpperCase().startsWith('NO_') && env[name] && !isInReach(env[name]));

/**
 * Builds the environment of agy.
 *
 * @param {Record<string, string | undefined>} env - The surrounding environment.
 * @param {string} temp - The folder for temporary files.
 * @returns {Record<string, string>} The complete environment. A proxy whose address holds a password is left out.
 */
export const agyEnv = (env, temp) => {
  const secret = proxiesWithPassword(env);
  const names = [...TAKEN_OVER, ...PROXIES].filter((name) => env[name] !== undefined && !secret.includes(name));
  return { ...Object.fromEntries(names.map((name) => [name, env[name]])), ...FIXED, TMPDIR: temp };
};
