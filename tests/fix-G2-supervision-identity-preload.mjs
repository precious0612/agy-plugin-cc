// SPDX-License-Identifier: Apache-2.0
/**
 * @file Makes the process identity reads of chosen pids fail in the process that imports it, as a transient `ps` or `/proc` failure does.
 *
 * A test passes the file to a child process with `--import`, so it runs before the plugin loads its
 * process module. `G2_TEST_FAIL_IDENTITY_PIDS` lists the pids, comma-separated; `self` names the
 * importing process. `G2_TEST_FAIL_IDENTITY_TIMES` bounds the failures per pid; unset fails every
 * read. `G2_TEST_FAIL_IDENTITY_LOG` names a file that receives one line per failed read. Census
 * reads of all processes and command-line reads stay real.
 */

import { appendFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import process from 'node:process';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const childProcess = require('node:child_process');
const fsPromises = require('node:fs/promises');

const pids = new Set(
  (process.env.G2_TEST_FAIL_IDENTITY_PIDS ?? '')
    .split(',')
    .filter(Boolean)
    .map((value) => (value === 'self' ? String(process.pid) : value)),
);
const limit = process.env.G2_TEST_FAIL_IDENTITY_TIMES ? Number(process.env.G2_TEST_FAIL_IDENTITY_TIMES) : Infinity;
const failures = new Map();

const failNow = (pid, source) => {
  if (!pids.has(pid)) return false;
  const count = failures.get(pid) ?? 0;
  if (count >= limit) return false;
  failures.set(pid, count + 1);
  if (process.env.G2_TEST_FAIL_IDENTITY_LOG) appendFileSync(process.env.G2_TEST_FAIL_IDENTITY_LOG, `${process.pid} ${source} ${pid}\n`);
  return true;
};

const transient = (message) => Object.assign(new Error(message), { code: 'EAGAIN', stdout: '', stderr: '' });

// WHY: the process module promisifies execFile once at load, so the failure goes into the promisified form that it uses.
const execFile = childProcess.execFile;
const execFileAsync = promisify(execFile);
const failingExecFile = function (...args) {
  return execFile.apply(this, args);
};
failingExecFile[promisify.custom] = async (command, args, options) => {
  const list = Array.isArray(args) ? args.map(String) : [];
  const pid = list.includes('-p') ? list[list.indexOf('-p') + 1] : null;
  if (command === '/bin/ps' && pid && list.some((arg) => arg.includes('lstart')) && failNow(pid, 'ps')) throw transient('spawn /bin/ps EAGAIN');
  return execFileAsync(command, args, options);
};
childProcess.execFile = failingExecFile;

const readFile = fsPromises.readFile;
fsPromises.readFile = async (path, ...rest) => {
  const pid = typeof path === 'string' ? path.match(/^\/proc\/(\d+)\/stat$/)?.[1] : null;
  if (pid && failNow(pid, 'proc')) throw transient(`EAGAIN: ${path}`);
  return readFile(path, ...rest);
};

syncBuiltinESMExports();
