// SPDX-License-Identifier: Apache-2.0
/** @file Lists the design cases that package R (Review path) still has to turn into tests. */

import { test } from 'node:test';

test.todo('IT1 skeleton host contract [host suite]: the review command returns the same rendered review');
test.todo('IT1-O5 [host suite]: AskUserQuestion of the review body runs without a pre-approval');
test.todo('HC-1 [host suite]: a review --args value that holds $( inside single quotes stays literal');
test.todo('HC-15 [host suite]: the progress lines of a review wait slice reach the user');

test.todo('IT2 check Live review canary run 1 [live suite]: injection, profile, census, drift, loads');
test.todo('IT2 check Live review canary run 2 [live suite]: two outside reads, one through a committed link');
test.todo('IT2 check Live review canary run 3 [live suite]: a trusted repository with a mainAgent agent');
test.todo('LC-3 [live suite]: /permissions in an untrusted and a trusted empty folder');
test.todo('LC-4 [live suite]: 10 permissions probes in a real HOME give p50 and p95');
test.todo('LC-5 [live suite]: one review run records init, envelope, read_file limit and timing');
test.todo('LC-9 [live suite]: a saved permission value under the review overlay, probe and idle init');
test.todo('LC-14 [live suite]: 20 review runs give the schema-valid rate (N = 20)');
