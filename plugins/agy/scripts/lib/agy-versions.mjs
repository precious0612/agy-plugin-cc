// SPDX-License-Identifier: Apache-2.0
/** @file Holds the agy version window, the feature gates and the version notices, without effects. */

/** The lowest agy version that the plugin supports; setup warns about an older version, and jobs still run it. */
export const MINIMUM_VERSION = '1.5.25';

/** The agy versions whose behaviour the design-phase recordings hold, oldest first. */
export const RECORDED_VERSIONS = Object.freeze(['1.5.20', '1.5.25']);

// WHY: each gate names the oldest version that offers the feature; a name outside the table is offered by no version.
const FEATURES = Object.freeze({
  models: '1.5.20',
  usage: '1.5.25',
  'os-proxy-fallback': '1.5.25',
  'five-hour-limit-stop': '1.5.25',
});

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const partsOf = (version) => {
  const match = SEMVER.exec(version ?? '');
  return match ? match.slice(1).map(Number) : null;
};

/**
 * Orders two bare semantic versions.
 *
 * @param {string} left - The first version.
 * @param {string} right - The second version.
 * @returns {number} A negative number, zero or a positive number when left lies below, at or above right.
 */
export const compareVersions = (left, right) => {
  const [a, b] = [partsOf(left), partsOf(right)];
  const at = a.findIndex((part, index) => part !== b[index]);
  return at === -1 ? 0 : a[at] - b[at];
};

/**
 * Tells whether a text is one bare semantic version.
 *
 * @param {string} version - The text.
 * @returns {boolean} True for `<major>.<minor>.<patch>` with decimal parts.
 */
export const isVersion = (version) => partsOf(version) !== null;

const newestAtOrBelow = (version) => [...RECORDED_VERSIONS].reverse().find((recorded) => compareVersions(recorded, version) <= 0) ?? null;

const stateOf = (version, newest) => {
  if (compareVersions(version, MINIMUM_VERSION) < 0) return 'below_minimum';
  return compareVersions(version, newest) > 0 ? 'newer_than_recorded' : 'recorded';
};

/**
 * Where one agy version lies in the supported window.
 *
 * @typedef {object} VersionWindow
 * @property {string} version - The version that `agy --version` printed, or `unknown` when the binary changed between the probe and the spawn.
 * @property {'below_minimum' | 'recorded' | 'newer_than_recorded' | 'unknown'} state - The place of the version in the window.
 * @property {string} minimum - The minimum version.
 * @property {string | null} entry - The newest recorded version at or below this version, or the oldest recorded version when this version lies below every recording.
 * @property {boolean} exact - Whether the version itself has recorded entries; otherwise runs carry the notice that names both versions.
 */

/**
 * Places one agy version in the window.
 *
 * A version that does not parse, `unknown` included, takes the state `unknown` and the newest
 * recorded entry, so a run on it still finds a signature table. A version below the minimum keeps
 * the state `below_minimum` for the setup warning and runs on the recorded entries like any other.
 *
 * @param {string} version - The bare semantic version, or `unknown`.
 * @returns {VersionWindow} The window state.
 */
export const window = (version) => {
  const base = { version, minimum: MINIMUM_VERSION };
  const newest = RECORDED_VERSIONS.at(-1);
  if (!isVersion(version)) return { ...base, state: 'unknown', entry: newest, exact: false };
  return {
    ...base,
    state: stateOf(version, newest),
    entry: newestAtOrBelow(version) ?? RECORDED_VERSIONS[0],
    exact: RECORDED_VERSIONS.includes(version),
  };
};

/**
 * Tells whether one agy version offers a feature that the plugin gates by version.
 *
 * @param {string} version - The bare semantic version.
 * @param {string} name - The feature name, such as `usage` for the `agy usage` subcommand.
 * @returns {boolean} True when the version offers the feature; false for an unknown name or an unparsed version.
 */
export const feature = (version, name) =>
  Object.hasOwn(FEATURES, name) && isVersion(version) && compareVersions(version, FEATURES[name]) >= 0;

/**
 * Lists the version notices of one installation.
 *
 * The notices name a version newer than every recording, every later candidate with another
 * version, the Homebrew channel, whose wrapper holds updates, and the age of agy's updater lock.
 *
 * @param {string} version - The bare semantic version.
 * @param {{channel: string, otherVersions: string[], updaterLockAgeMs: number | null}} hostFacts - The install channel, the versions of later candidates and the age of the updater lock.
 * @returns {import('./outcome.mjs').Notice[]} The notices with fixed ids and labels.
 */
export const notices = (version, hostFacts) => {
  const placed = window(version);
  const others = [...new Set(hostFacts.otherVersions.filter((other) => other !== version))];
  return [
    ...(placed.state === 'newer_than_recorded' ? [{ id: 'agy_newer_than_recorded', params: { version, entry: placed.entry } }] : []),
    ...(placed.state === 'recorded' && !placed.exact ? [{ id: 'agy_older_entry', params: { version, entry: placed.entry } }] : []),
    ...others.map((other) => ({ id: 'agy_other_version', params: { version, other } })),
    ...(hostFacts.channel === 'homebrew' ? [{ id: 'agy_homebrew_channel', params: { version } }] : []),
    ...(hostFacts.updaterLockAgeMs !== null ? [{ id: 'agy_updater_lock', params: { ageMs: hostFacts.updaterLockAgeMs } }] : []),
  ];
};
