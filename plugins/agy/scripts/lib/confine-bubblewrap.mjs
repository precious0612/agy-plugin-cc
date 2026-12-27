// SPDX-License-Identifier: Apache-2.0
/** @file Translates confinement rules into the arguments of bubblewrap on Linux. */

// WHY: /usr/local and /opt stay closed, because tools beyond the system come only from the declared toolchain.
const SYSTEM_FOLDERS = ['/usr/bin', '/usr/lib', '/usr/lib32', '/usr/lib64', '/usr/libexec', '/usr/sbin', '/usr/share', '/bin', '/lib', '/lib32', '/lib64', '/sbin', '/etc'];
// WHY: /etc/resolv.conf is often a link into this folder.
const RESOLVER_FOLDER = '/run/systemd/resolve';

const NAMESPACES = [
  '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup-try', '--disable-userns',
  '--cap-drop', 'ALL', '--new-session', '--die-with-parent',
];

const optional = (path) => ['--ro-bind-try', path, path];
const readOnly = (path) => ['--ro-bind', path, path];
const hidden = ({ path, kind }) => (kind === 'folder' ? ['--perms', '0000', '--tmpfs', path, '--remount-ro', path] : ['--ro-bind', '/dev/null', path]);

/**
 * Builds the arguments that run a program under the rules.
 *
 * The program sees an empty root that holds only the named folders. The mounts apply in the given
 * order, therefore the guarded paths come last. With `network`, the program shares the network of
 * the host, loopback and abstract sockets included; without it, the program gets an empty one.
 *
 * @param {import('./confine-rules.mjs').ConfinementRules} rules - The rules; every guarded path exists.
 * @param {{command: string, args: string[], cwd: string}} program - The program to run and its working folder.
 * @returns {string[]} The arguments of bubblewrap.
 */
export const bubblewrapArgs = ({ read, write, keep, deny, network }, { command, args, cwd }) => [
  ...NAMESPACES,
  ...(network ? [] : ['--unshare-net']),
  ...[...SYSTEM_FOLDERS, ...(network ? [RESOLVER_FOLDER] : [])].flatMap(optional),
  '--proc', '/proc', '--dev', '/dev',
  ...read.flatMap(readOnly),
  ...write.flatMap((path) => ['--bind', path, path]),
  ...keep.flatMap(({ path }) => readOnly(path)),
  ...deny.flatMap(hidden),
  '--remount-ro', '/',
  '--chdir', cwd, '--', command, ...args,
];
