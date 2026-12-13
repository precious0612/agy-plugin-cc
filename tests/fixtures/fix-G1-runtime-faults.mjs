// SPDX-License-Identifier: Apache-2.0
/**
 * @file Injects process faults into a job worker for the runtime tests, loaded with `--import` through NODE_OPTIONS.
 *
 * The module acts only in the worker process, whose argv names the `worker` subcommand.
 * `FIX_G1_KILL_LOG` names a file that receives one line for each `process.kill` call.
 * `FIX_G1_IDENTITY_FAILS` makes that many one-process `ps` reads of the spawned agy fail, as a
 * fork failure does on macOS.
 */

import cp from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import process from 'node:process';
import util from 'node:util';

const env = process.env;
const inWorker = process.argv.includes('worker');

if (inWorker && env.FIX_G1_KILL_LOG) {
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    appendFileSync(env.FIX_G1_KILL_LOG, `${JSON.stringify({ pid, signal: signal ?? 'SIGTERM', at: Date.now() })}\n`);
    return kill(pid, signal);
  };
}

if (inWorker && env.FIX_G1_IDENTITY_FAILS) {
  const state = { agyPid: null, failed: 0, limit: Number(env.FIX_G1_IDENTITY_FAILS) };
  const spawn = cp.spawn;
  cp.spawn = function spawnRecorded(command, args, options) {
    const child = spawn.call(this, command, args, options);
    // WHY: only the print-mode run of agy carries --input-format, so the probes keep their identity reads.
    if (Array.isArray(args) && args.includes('--input-format')) state.agyPid = child.pid;
    return child;
  };
  const execFile = cp.execFile;
  const promised = execFile[util.promisify.custom];
  const execFileFaulty = function execFileFaulty(...all) {
    return execFile.apply(this, all);
  };
  execFileFaulty[util.promisify.custom] = (file, args, options) => {
    const readsAgy = Array.isArray(args) && args.includes('-p') && args[args.indexOf('-p') + 1] === String(state.agyPid);
    if (readsAgy && state.failed < state.limit) {
      state.failed += 1;
      return Promise.reject(Object.assign(new Error('simulated identity read failure'), { code: 'EAGAIN', stdout: '' }));
    }
    return promised(file, args, options);
  };
  cp.execFile = execFileFaulty;
  syncBuiltinESMExports();
}
