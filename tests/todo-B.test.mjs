// SPDX-License-Identifier: Apache-2.0
/** @file Lists the design cases that package B (Supervision and runtime) still has to turn into tests. */

import { test } from 'node:test';

test.todo('IT3 check Fork-mode wait (hook part) [host suite]: a detached child of a hook outlives the hook');
test.todo('IT3 check Live supervision canary run 1 [live suite]: cancel after 70 s of sleep, 0 survivors');
test.todo('IT3 check Live supervision canary run 2 [live suite]: a follow-up ends by turn limit or backstop');
test.todo('LC-8 [live suite]: three parallel probes every 5 min for 70 min keep the sign-in');
test.todo('LC-10 [live suite]: supervision canary, cross-version follow-up, AGYCC_JOB, dead-worker survivors');
