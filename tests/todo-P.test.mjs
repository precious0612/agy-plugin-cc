// SPDX-License-Identifier: Apache-2.0
/** @file Lists the design cases of package P (setup and environment) that wait for a plugin fix, another runtime, or a host or live suite. */

import { test } from 'node:test';

// Cases that a plugin fix unblocks.
test.todo('IT5 No terminal [blocked: agy --version and agy --help run through spawnSync in the group and session of the caller]');
test.todo('IT5 Policy matrix [blocked: setup lists managed policies by key only; the degraded-mode messages of the matrix rows are not built]');
test.todo('IT5 Probe duration [blocked: setup never collects the permissions-probe durations, so the report shows no median or maximum]');

// Cases that need another runtime or a suite runner that this build lacks.
test.todo('IT5 Node.js floor: the suite passes on the 22 line and newer LTS lines [needs Node.js 22 and LTS runtimes in CI]');
test.todo('IT5 Live and host suites on request: each case prints its run count first [needs the live and host suite runners]');
test.todo('IT5 Hermetic run: 0 writes outside temp folders and no network across the suite [needs a suite-wide audit of HOME and the repository; the B census checks leaked processes]');

test.todo('HC-1 [host suite]: companion entry across an update, CLAUDE_PLUGIN_ROOT in allowed-tools, path *');
test.todo('HC-2 [host suite]: sandbox signals in sandboxed, excluded, retried and unsandboxed calls');
test.todo('HC-3 [host suite]: policy matrix with a managed file; user file under CLAUDE_CONFIG_DIR and scrub');
test.todo('HC-4 [host suite]: permission_mode in the Stop and PreToolUse inputs');
test.todo('HC-5 [host suite]: the version field of the transcript');
test.todo('HC-6 [host suite]: sandbox_retry in manual and auto modes, one retry, hardening rules, forwarder');
test.todo('HC-8 [host suite]: Linux and WSL2 root-write error code, bind result and sandbox variables');
test.todo('HC-9 [host suite]: one notice per session below Node.js 22; hook notices below Node.js 12.17');

test.todo('LC-1 [live suite]: version form, help flags, ACP initialize, channel, updater lock, IDE launcher');
test.todo('LC-2 [live suite]: agy models signed in and out, exit codes, print-mode auth form, SSH start');
test.todo('LC-3 [live suite] (P part): the shape and the exit codes of agy usage --json');
test.todo('LC-4 [live suite]: 10 idle starts to init and 10 permissions probes: p50 and p95');
test.todo('LC-5 [live suite] (P part): envelope and step token usage; user_input and first-step delays');
test.todo('LC-7 [live suite]: a proxy on a closed local port: class, time, first request, agy models after');
test.todo('LC-8 [live suite]: three parallel permissions probes every 5 min for 70 min with sign-in checks');
