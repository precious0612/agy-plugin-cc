// SPDX-License-Identifier: Apache-2.0
/** @file Lists the design cases of package E (stop-time review gate) that wait for a plugin fix or for a host or live suite. */

import { test } from 'node:test';

// Cases that a plugin fix unblocks.

// Host-contract and live-contract cases.
test.todo('HC-11 [host suite]: the Stop input, stop_hook_active after a block, the block rendering');
test.todo('HC-12 [host suite]: a detached gate worker after the Stop entry ends, timeout and interrupt');
test.todo('LC-16 [live suite]: five gate runs on a fixture window record the verdict forms and phases');
