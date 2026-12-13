// SPDX-License-Identifier: Apache-2.0
/** @file Lists the design cases that package D (Task path) still has to turn into tests. */

import { test } from 'node:test';

test.todo('D2 gate (further mint in the rescue turn) [host suite]: the suite records this residual');
test.todo('D2 gate (replayed mint line) [host suite]: default mode prompts; auto-mode decision recorded');
test.todo('D2 gate (ticket file written by Claude) [host suite]: host decisions recorded in both modes');
test.todo('D2 gate (plan mode) [host suite]: the suite records the host behaviour for every path');

test.todo('Forwarder routing (body part) [host suite]: the body launches only after a failed Agent call');
test.todo('Init table pin [blocked: the SP-09 run B recording is lost; its fixture takes the init value from the written capture of that run, so LC-12 confirms it]');
test.todo('D2 host probes [host suite]: one job per rescue; plain request, mention and Bash create 0 jobs');
test.todo('Posture probes [host suite]: hook inputs and the permission mode in default, auto and plan mode');
test.todo('Fork-mode wait [host suite]: --wait returns in the invoking turn; forwarder prompt facts recorded');
test.todo('Argument canary [host suite]: quote, $(...) and backquote run nothing and stay literal');

test.todo('HC-7 [host suite]: forwarder approval, classifier and failed Agent call facts; argument canary');
test.todo('LC-12 [live suite]: write and read-only tasks in an untrusted repository; outside allow rule');
test.todo('LC-13 [live suite]: write task with the terminal-sandbox option per agy version and platform');
