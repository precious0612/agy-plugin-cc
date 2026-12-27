// SPDX-License-Identifier: Apache-2.0
/** @file Checks what the system-call filter answers, by running its instructions over the calls that matter. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterCount } from '../plugins/agy/scripts/lib/confine-check.mjs';
import { seccompFilter } from '../plugins/agy/scripts/lib/confine-seccomp.mjs';
import { forAll } from './generators.mjs';

const AUDIT = Object.freeze({ x64: 0xc000003e, arm64: 0xc00000b7, i386: 0x40000003, arm: 0x40000028 });
const CALLS = Object.freeze({
  x64: { read: 0, socket: 41, socketpair: 53, connect: 42, clone: 56, execve: 59, add_key: 248, request_key: 249, keyctl: 250, io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427 },
  arm64: { read: 63, socket: 198, socketpair: 199, connect: 203, clone: 220, execve: 221, add_key: 217, request_key: 218, keyctl: 219, io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427 },
});
const FAMILY = Object.freeze({ unix: 1, ipv4: 2, ipv6: 10, netlink: 16, packet: 17, bluetooth: 31, alg: 38, vsock: 40, xdp: 44 });
const [ALLOW, KILL, NOT_IMPLEMENTED, NO_SUCH_FAMILY] = [0x7fff0000, 0x80000000, 0x00050026, 0x00050061];

/**
 * Runs a classic BPF program over one system call, as the kernel does for the instructions that a filter may use.
 *
 * @param {Buffer} filter - The instructions.
 * @param {{audit: number, number: number, argument?: number}} call - The processor constant, the call number and the low half of the first argument.
 * @returns {number} The answer of the filter.
 */
const answer = (filter, { audit, number, argument = 0 }) => {
  const data = new Map([[0, number >>> 0], [4, audit >>> 0], [16, argument >>> 0]]);
  const at = (index) => ({ code: filter.readUInt16LE(index * 8), whenTrue: filter.readUInt8(index * 8 + 2), whenFalse: filter.readUInt8(index * 8 + 3), value: filter.readUInt32LE(index * 8 + 4) });
  const step = (index, register) => {
    const { code, whenTrue, whenFalse, value } = at(index);
    if (code === 0x06) return value;
    if (code === 0x20) return step(index + 1, data.get(value));
    assert.ok(code === 0x15 || code === 0x35, `instruction ${index} is known`);
    const holds = code === 0x15 ? register === value : register >= value;
    return step(index + 1 + (holds ? whenTrue : whenFalse), register);
  };
  return step(0, 0);
};

const ARCHES = ['x64', 'arm64'];
const ask = (arch, call, argument) => answer(seccompFilter(arch), { audit: AUDIT[arch], number: CALLS[arch][call], argument });

test('Confinement filter: only sockets for local use, IPv4, IPv6 and netlink can be opened', () => {
  for (const arch of ARCHES) {
    for (const call of ['socket', 'socketpair']) {
      const answers = Object.fromEntries(Object.entries(FAMILY).map(([name, family]) => [name, ask(arch, call, family)]));
      const [yes, no] = [ALLOW, NO_SUCH_FAMILY];
      assert.deepEqual(answers, { unix: yes, ipv4: yes, ipv6: yes, netlink: yes, packet: no, bluetooth: no, alg: no, vsock: no, xdp: no }, `${arch} ${call}`);
    }
  }
});

test('Confinement filter: the key ring and io_uring look like calls that the kernel does not have', () => {
  for (const arch of ARCHES) {
    for (const call of ['add_key', 'request_key', 'keyctl', 'io_uring_setup', 'io_uring_enter', 'io_uring_register']) assert.equal(ask(arch, call), NOT_IMPLEMENTED, `${arch} ${call}`);
    for (const call of ['read', 'connect', 'clone', 'execve']) assert.equal(ask(arch, call), ALLOW, `${arch} ${call}`);
  }
});

test('Confinement filter: every other call stays allowed, and the first argument matters for sockets only', () => {
  forAll(3000, 20270101, (random) => {
    for (const arch of ARCHES) {
      const number = Math.floor(random() * 600);
      const argument = Math.floor(random() * 2 ** 32);
      const name = Object.keys(CALLS[arch]).find((call) => CALLS[arch][call] === number);
      if (name && !['read', 'connect', 'clone', 'execve'].includes(name)) return;
      assert.equal(answer(seccompFilter(arch), { audit: AUDIT[arch], number, argument }), ALLOW, `${arch} ${number}`);
    }
  });
});

test('Confinement filter: the second interface of x86-64 and the calls of another processor open no way around it', () => {
  const second = 0x40000000;
  for (const call of Object.values(CALLS.x64)) assert.equal(answer(seccompFilter('x64'), { audit: AUDIT.x64, number: call + second, argument: FAMILY.vsock }), NOT_IMPLEMENTED);
  assert.equal(answer(seccompFilter('x64'), { audit: AUDIT.x64, number: 0xffffffff }), NOT_IMPLEMENTED);
  for (const [arch, foreign] of [['x64', 'i386'], ['x64', 'arm64'], ['arm64', 'arm'], ['arm64', 'x64']]) {
    assert.equal(answer(seccompFilter(arch), { audit: AUDIT[foreign], number: 102, argument: FAMILY.unix }), KILL, `${foreign} on ${arch}`);
  }
});

test('Confinement filter: no part of a filter is a valid filter', () => {
  assert.deepEqual(ARCHES.map((arch) => seccompFilter(arch).length / 8), [23, 21], 'only x86-64 has a second interface to close');
  for (const arch of ARCHES) {
    const filter = seccompFilter(arch);
    const count = filter.length / 8;
    const jumpOf = (index) => index + 1 + Math.max(filter.readUInt8(index * 8 + 2), filter.readUInt8(index * 8 + 3));
    // WHY: the kernel rejects a program with a jump behind its end, and the second instruction jumps to the last one.
    assert.equal(jumpOf(1), count - 1, arch);
    for (let index = 0; index < count; index += 1) if (filter.readUInt16LE(index * 8) !== 0x06 && filter.readUInt16LE(index * 8) !== 0x20) assert.ok(jumpOf(index) < count, `${arch} ${index}`);
  }
});

test('Confinement filter: a processor without a known list has no filter', () => {
  for (const arch of ['ia32', 'arm', 'riscv64', 'toString', '']) assert.equal(seccompFilter(arch), null, arch);
});

test('Confinement filter: the count comes from the process status, and an old kernel names only the mode', () => {
  assert.equal(filterCount('Name:\tsh\nSeccomp:\t2\nSeccomp_filters:\t3\nSpeculation\n'), 3);
  assert.equal(filterCount('Seccomp:\t0\nSeccomp_filters:\t0\n'), 0);
  assert.equal(filterCount('Name:\tsh\nSeccomp:\t2\n'), 2);
  assert.equal(filterCount(''), 0);
});
