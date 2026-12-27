// SPDX-License-Identifier: Apache-2.0
/** @file Translates confinement rules into the arguments of bubblewrap on Linux. */

import { dirname } from 'node:path';
import { isWithin } from './confine-rules.mjs';
import { FILTER_DESCRIPTOR, REPORT_DESCRIPTOR } from './confine-start.mjs';

// WHY: /usr/local and /opt stay closed, because tools beyond the system come only from the declared toolchain.
const SYSTEM_FOLDERS = ['/usr/bin', '/usr/lib', '/usr/lib32', '/usr/lib64', '/usr/libexec', '/usr/sbin', '/usr/share', '/bin', '/lib', '/lib32', '/lib64', '/sbin'];
// WHY: other files below /etc can hold passwords that every user of the machine may read.
const SYSTEM_SETTINGS = [
  'alternatives', 'ca-certificates', 'crypto-policies', 'gai.conf', 'group', 'host.conf', 'hosts', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'localtime', 'mime.types',
  'nsswitch.conf', 'os-release', 'passwd', 'pki/ca-trust', 'pki/tls/certs', 'protocols', 'resolv.conf', 'services', 'ssl/certs', 'ssl/openssl.cnf', 'terminfo', 'timezone',
].map((name) => `/etc/${name}`);

const NAMESPACES = [
  '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup-try', '--disable-userns',
  '--cap-drop', 'ALL', '--new-session', '--die-with-parent',
  '--add-seccomp-fd', String(FILTER_DESCRIPTOR), '--json-status-fd', String(REPORT_DESCRIPTOR),
];

const optional = (path) => ['--ro-bind-try', path, path];
const readOnly = (path) => ['--ro-bind', path, path];
const writable = (path) => ['--bind', path, path];
const hidden = (path) => ['--perms', '0000', '--tmpfs', path, '--remount-ro', path];

const foldersBetween = (root, path) => {
  const parent = dirname(path);
  return parent === root ? [] : [...foldersBetween(root, parent), parent];
};

/**
 * Lists the folders between a writable folder and a guarded path in it, parents first.
 *
 * @param {string[]} write - The writable folders.
 * @param {string[]} guarded - The guarded paths.
 * @returns {string[]} The folders without duplicates.
 */
const parentsToPin = (write, guarded) => {
  const parents = guarded.flatMap((path) => write.filter((root) => root !== path && isWithin(path, root)).flatMap((root) => foldersBetween(root, path)));
  return [...new Set(parents)].sort((a, b) => a.length - b.length);
};

/**
 * Builds the arguments that run a program under the rules.
 *
 * The program sees an empty root that holds only the named folders. The mounts apply in the given
 * order, therefore the guarded paths come last. With `network`, the program shares the network of
 * the host, loopback and abstract sockets included; without it, the program gets an empty one. The
 * tool needs two more descriptors, so only `startConfined` can start the result.
 *
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules; every guarded path inside a grant is a folder.
 * @param {{command: string, args: string[], cwd: string}} program - The program to run and its working folder.
 * @returns {string[]} The arguments of bubblewrap.
 */
export const bubblewrapArgs = ({ read, write, keep, deny, network }, { command, args, cwd }) => {
  // WHY: a path outside every grant does not exist for the program, so it needs no mount.
  const insideGrant = ({ path }) => [...read, ...write].some((grant) => isWithin(path, grant));
  const [kept, denied] = [keep, deny].map((guarded) => guarded.filter(insideGrant).map(({ path }) => path));
  return [
    ...NAMESPACES,
    ...(network ? [] : ['--unshare-net']),
    ...[...SYSTEM_FOLDERS, ...SYSTEM_SETTINGS].flatMap(optional),
    '--proc', '/proc', '--dev', '/dev',
    ...read.flatMap(readOnly),
    ...write.flatMap(writable),
    // WHY: Linux refuses to rename a mount point, but not the folder around it, and the program could then put its own files at the guarded path.
    ...parentsToPin(write, [...kept, ...denied]).flatMap(writable),
    ...kept.flatMap(readOnly),
    ...denied.flatMap(hidden),
    '--remount-ro', '/',
    '--chdir', cwd, '--', command, ...args,
  ];
};
