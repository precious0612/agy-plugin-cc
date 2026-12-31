// SPDX-License-Identifier: Apache-2.0
/** @file Schedules file replacements and worker signal behavior at observed events of one reaper pass. */

import childProcess from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

const failure = (code) => Object.assign(new Error(code), { code });
const reading = (flags = 'r') => typeof flags === 'string'
  ? flags.startsWith('r') && !flags.includes('+')
  : !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND));

/**
 * Publishes a staged record at the observed event.
 *
 * WHY: a fresh cancellation must start its clock at publication, after process startup.
 *
 * @param {string} dir - The job folder.
 * @param {string} file - The target name.
 * @param {string} source - The staged record.
 * @returns {void}
 * @throws {Error} When stamping or moving the fixture fails.
 */
const publish = (dir, file, source) => {
  if (file === 'cancel.json') {
    const cancel = JSON.parse(fs.readFileSync(source, 'utf8'));
    cancel.requestedAt ??= new Date().toISOString();
    fs.writeFileSync(source, JSON.stringify(cancel));
  }
  fs.renameSync(source, join(dir, file));
};

/**
 * Installs the file and process observations for one pass.
 *
 * WHY: observing the record reads and signals makes their order independent of startup time.
 *
 * @param {object} config - Job paths, signal mode, actions and delayed read threshold.
 * @returns {void}
 */
const install = ({ dir, pid, mode, actions, log, waitMs }) => {
  const seen = new Set();
  const pending = new Set(actions);
  const event = (name, deliver) => {
    if (seen.has(name)) return deliver?.();
    for (const action of pending) {
      if (!action.events.includes(name)) continue;
      pending.delete(action);
      for (const [file, source] of Object.entries(action.files)) publish(dir, file, source);
    }
    const sent = deliver?.();
    seen.add(name);
    fs.appendFileSync(log, `${name}\n`);
    return sent;
  };

  const files = new Map(['request.json', 'state.json', 'launch.json', 'result.json'].map((file) => [join(dir, file), file]));
  const lastEnd = new Map();
  const now = () => process.hrtime.bigint();
  const gap = BigInt(waitMs) * 1_000_000n;
  const look = (path, read) => {
    const file = files.get(path);
    // WHY: readFileSync by path can itself call openSync, while a checked reader opens the path and then reads a descriptor.
    if (!file || lastEnd.get(file) === null) return read();
    const previous = lastEnd.get(file);
    const afterKill = seen.has('kill');
    if (previous !== undefined) {
      if (file === 'request.json') event('second read');
      if (now() - previous.end >= gap) {
        event(`second look ${file}`);
        if (previous.afterKill && afterKill) event(`second look ${file} after kill`);
      }
    }
    lastEnd.set(file, null);
    try {
      return read();
    } finally {
      lastEnd.set(file, { end: now(), afterKill });
    }
  };

  const unconfirmed = () => mode === 'unconfirmed' && seen.has('delivered');
  const hidden = (path) => unconfirmed() && path === `/proc/${pid}/stat`;
  const { openSync, readFileSync, linkSync } = fs;
  fs.openSync = (path, flags, ...rest) => reading(flags)
    ? look(path, () => openSync(path, flags, ...rest))
    : openSync(path, flags, ...rest);
  fs.readFileSync = (path, ...rest) => {
    if (hidden(path)) throw failure('EAGAIN');
    return look(path, () => readFileSync(path, ...rest));
  };
  fs.linkSync = (source, path) => {
    const result = linkSync(source, path);
    if (path === join(dir, 'reap.json')) event('record');
    return result;
  };

  const { readFile } = fsPromises;
  fsPromises.readFile = async (path, ...rest) => {
    if (hidden(path)) throw failure('EAGAIN');
    return readFile(path, ...rest);
  };
  // WHY: both macOS identity and command-line reads use the promisified form captured at module load.
  const { execFile } = childProcess;
  const run = promisify(execFile);
  childProcess.execFile = (...args) => execFile(...args);
  childProcess.execFile[promisify.custom] = async (command, args, ...rest) => {
    if (unconfirmed() && command === '/bin/ps' && args.some((arg, i) => arg === '-p' && String(args[i + 1]) === String(pid))) throw failure('EAGAIN');
    return run(command, args, ...rest);
  };

  const kill = process.kill.bind(process);
  process.kill = (target, signal) => {
    if (target === pid && signal === 0) {
      event('probe');
      if (unconfirmed()) return true;
    }
    if (signal !== 'SIGKILL' || Math.abs(target) !== pid) return kill(target, signal);
    event('kill');
    if (mode === 'refused') throw failure('EPERM');
    const deliver = () => event('delivered', () => kill(target, signal));
    if (mode === 'late') {
      setImmediate(deliver);
      return true;
    }
    const sent = deliver();
    if (mode === 'ended') throw failure('ESRCH');
    return sent;
  };
  syncBuiltinESMExports();
};

if (process.argv[2] === 'reap' && process.env.B_REAPER_RACE) install(JSON.parse(process.env.B_REAPER_RACE));
