// SPDX-License-Identifier: Apache-2.0
/** @file Builds the system-call filter that closes what the namespaces of bubblewrap leave open on Linux: sockets of a virtual machine and the key ring of the kernel. */

import { Buffer } from 'node:buffer';

// The numbers come from the Linux headers: audit.h, unistd_64.h for x86-64 and the generic unistd.h for arm64.
// `denied` holds keyctl, add_key, request_key and the three io_uring calls; `sockets` holds socket and socketpair.
const PROCESSORS = Object.freeze({
  x64: { audit: 0xc000003e, hasSecondInterface: true, denied: [250, 248, 249, 425, 426, 427], sockets: [41, 53] },
  arm64: { audit: 0xc00000b7, hasSecondInterface: false, denied: [219, 217, 218, 425, 426, 427], sockets: [198, 199] },
});

const [LOAD, JUMP_IF_EQUAL, JUMP_IF_NOT_BELOW, RETURN] = [0x20, 0x15, 0x35, 0x06];
const [CALL_NUMBER, PROCESSOR, FIRST_ARGUMENT] = [0, 4, 16];
const [ALLOW, KILL] = [0x7fff0000, 0x80000000];
const refuseWith = (errno) => 0x00050000 + errno;
// WHY: programs treat "not implemented" as an old kernel and fall back, while they report "not permitted" as a failure.
const NOT_IMPLEMENTED = refuseWith(38);
const NO_SUCH_FAMILY = refuseWith(97);

// Unix, IPv4, IPv6 and netlink sockets, which name resolution and local servers need.
const FAMILIES = [1, 2, 10, 16];
// WHY: x86-64 offers every call a second time with this bit set, so the numbers alone would leave a way around the filter.
const SECOND_INTERFACE = 0x40000000;

const instructionsFor = ({ audit, hasSecondInterface, denied, sockets }) => {
  const named = denied.length + sockets.length;
  const body = [
    [LOAD, 0, 0, CALL_NUMBER],
    ...(hasSecondInterface ? [[JUMP_IF_NOT_BELOW, 0, 1, SECOND_INTERFACE], [RETURN, 0, 0, NOT_IMPLEMENTED]] : []),
    ...denied.map((number, index) => [JUMP_IF_EQUAL, named - index, 0, number]),
    ...sockets.map((number, index) => [JUMP_IF_EQUAL, sockets.length - index + 1, 0, number]),
    [RETURN, 0, 0, ALLOW],
    [RETURN, 0, 0, NOT_IMPLEMENTED],
    [LOAD, 0, 0, FIRST_ARGUMENT],
    ...FAMILIES.map((family, index) => [JUMP_IF_EQUAL, FAMILIES.length - index, 0, family]),
    [RETURN, 0, 0, NO_SUCH_FAMILY],
    [RETURN, 0, 0, ALLOW],
  ];
  // INVARIANT: the second instruction jumps to the last one, so the kernel rejects a filter that arrives cut off.
  return [[LOAD, 0, 0, PROCESSOR], [JUMP_IF_EQUAL, 0, body.length, audit], ...body, [RETURN, 0, 0, KILL]];
};

/**
 * Builds the filter for a processor as the bytes that bubblewrap hands to the kernel.
 *
 * The filter refuses sockets of every family except Unix, IPv4, IPv6 and netlink, the calls for
 * the key ring, and io_uring, which could open a socket without the socket call. It ends a program
 * that uses the calls of another processor type, such as a 32-bit program.
 *
 * @param {string} arch - The processor name of Node.js.
 * @returns {Buffer | null} The filter, or null for a processor whose call numbers are not known here.
 */
export const seccompFilter = (arch) => {
  if (!Object.hasOwn(PROCESSORS, arch)) return null;
  return Buffer.concat(
    instructionsFor(PROCESSORS[arch]).map(([code, whenTrue, whenFalse, value]) => {
      const instruction = Buffer.alloc(8);
      instruction.writeUInt16LE(code, 0);
      instruction.writeUInt8(whenTrue, 2);
      instruction.writeUInt8(whenFalse, 3);
      instruction.writeUInt32LE(value, 4);
      return instruction;
    }),
  );
};
