// SPDX-License-Identifier: Apache-2.0
/** @file Translates confinement rules into the arguments of sandbox-exec on macOS. */

const quotedList = (filter, values) => values.map((value) => `(${filter} "${value}")`).join(' ');

// WHY: only these parts of /System are open, because the data volume with every home folder also appears below /System/Volumes.
const SYSTEM_PROGRAMS = quotedList('subpath', [
  '/usr/bin', '/usr/lib', '/usr/libexec', '/usr/sbin', '/usr/share', '/bin', '/sbin',
  '/System/Library', '/System/iOSSupport', '/System/Cryptexes', '/System/Volumes/Preboot/Cryptexes', '/Library/Apple',
]);
// WHY: other files below /etc can hold passwords that every user of the machine may read.
const SYSTEM_SETTINGS = quotedList('subpath', [
  ...['group', 'hosts', 'localtime', 'passwd', 'paths', 'paths.d', 'protocols', 'resolv.conf', 'services', 'shells', 'ssl'].map((name) => `/private/etc/${name}`),
  '/private/var/db/dyld', '/private/var/db/timezone', '/private/var/run/resolv.conf', '/private/var/select',
]);
const SYSTEM_FILES = quotedList('literal', ['/', '/dev/null', '/dev/random', '/dev/urandom', '/dev/zero']);
const SYSTEM_LINKS = quotedList('literal', ['/etc', '/tmp', '/var']);

// WHY: a rule for all system values would also open the arguments and the environment of every process of the user.
const SYSTEM_VALUES = [
  quotedList('sysctl-name', [
    'hw.activecpu', 'hw.byteorder', 'hw.cachelinesize_compat', 'hw.cpufamily', 'hw.cputype', 'hw.logicalcpu', 'hw.logicalcpu_max',
    'hw.machine', 'hw.memsize', 'hw.model', 'hw.ncpu', 'hw.nperflevels', 'hw.packages', 'hw.pagesize', 'hw.pagesize_compat', 'hw.physicalcpu', 'hw.physicalcpu_max',
    'kern.argmax', 'kern.hostname', 'kern.maxfilesperproc', 'kern.maxproc', 'kern.osproductversion', 'kern.osrelease', 'kern.ostype',
    'kern.osvariant_status', 'kern.osversion', 'kern.secure_kernel', 'kern.usrstack64', 'kern.version',
    'machdep.cpu.brand_string', 'sysctl.proc_cputype', 'vm.loadavg',
  ]),
  quotedList('sysctl-name-prefix', ['hw.optional.arm.', 'hw.optional.armv8_', 'hw.perflevel']),
].join(' ');

const BASE = [
  '(version 1)',
  '(deny default)',
  '(allow process-fork)',
  '(allow signal process-info* (target same-sandbox))',
  `(allow sysctl-read ${SYSTEM_VALUES})`,
  '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
  `(allow file-read-metadata ${SYSTEM_LINKS})`,
  `(allow file-read* process-exec* file-map-executable ${SYSTEM_PROGRAMS})`,
  `(allow file-read* ${SYSTEM_FILES} ${SYSTEM_SETTINGS})`,
  '(allow file-write-data (literal "/dev/null"))',
];

const NETWORK = [
  '(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))',
  '(allow sysctl-read (sysctl-name-prefix "net.routetable."))',
  '(allow network-outbound (remote tcp "*:443") (remote udp "*:443") (literal "/private/var/run/mDNSResponder"))',
  // WHY: agy starts a language server on a free loopback port. The filter knows no single peer, so every local service becomes reachable as well.
  '(allow network-bind network-inbound (local ip "localhost:*"))',
  '(allow network-outbound (remote ip "localhost:*"))',
];

const pathsOf = (guarded) => guarded.map(({ path }) => path);

/**
 * Builds the arguments that run a program under the rules.
 *
 * Every path travels as a separate parameter value, so no character of a path can become part of
 * the profile. The last matching rule wins, therefore the guarded paths come last.
 *
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules.
 * @param {{command: string, args: string[]}} program - The program to run.
 * @returns {string[]} The arguments of sandbox-exec.
 */
export const seatbeltArgs = ({ read, write, keep, deny, network, services }, { command, args }) => {
  const groups = { READ: read, WRITE: write, KEEP: pathsOf(keep), DENY: pathsOf(deny) };
  const values = Object.entries(groups).flatMap(([group, paths]) => paths.flatMap((path, index) => ['-D', `${group}${index}=${path}`]));
  const rule = (group, action, filter) => groups[group].map((_, index) => `(${action} (${filter} (param "${group}${index}")))`);
  const profile = [
    ...BASE,
    ...(network ? NETWORK : []),
    ...(services.length > 0 ? [`(allow mach-lookup ${quotedList('global-name', services)})`] : []),
    ...['READ', 'WRITE'].flatMap((group) => rule(group, 'allow file-read-metadata', 'path-ancestors')),
    ...rule('READ', 'allow file-read* process-exec* file-map-executable', 'subpath'),
    ...rule('WRITE', 'allow file-read* file-write* process-exec* file-map-executable', 'subpath'),
    ...rule('KEEP', 'deny file-write*', 'subpath'),
    ...rule('DENY', 'deny file-read* file-write* process-exec* file-map-executable', 'subpath'),
    // WHY: a program that renames a parent folder would move a guarded path out of its rule, and one that replaces its own root by a link would redirect the component.
    ...['KEEP', 'DENY'].flatMap((group) => rule(group, 'deny file-write-unlink', 'path-ancestors')),
    ...rule('WRITE', 'deny file-write-unlink', 'literal'),
  ].join('\n');
  return [...values, '-p', profile, '--', command, ...args];
};
