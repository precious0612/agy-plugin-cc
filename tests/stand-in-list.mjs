// SPDX-License-Identifier: Apache-2.0
/** @file Answers for `ps` in a supervisor of the tests, only where the host refuses it: with the programs that this supervisor started itself. It must be imported before anything that reads such a list. */

import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import process from 'node:process';
import { promisify } from 'node:util';

const PS = '/bin/ps';
const { execFile, spawn, spawnSync } = childProcess;

const isAlive = ({ pid }) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

if (process.platform === 'darwin' && spawnSync(PS, ['-A']).status !== 0) {
  const started = [];
  childProcess.spawn = (...args) => {
    const child = spawn(...args);
    const [day, date, month, year, time] = new Date().toUTCString().replace(',', '').split(' ');
    if (child.pid !== undefined) started.push({ pid: child.pid, line: `${child.pid} ${process.pid} ${child.pid} ${day} ${month} ${date} ${time} ${year} node` });
    return child;
  };
  const listed = async (args) => ({ stdout: started.filter((one) => isAlive(one) && (!args.includes('-p') || args.includes(String(one.pid)))).map(({ line }) => line).join('\n') });
  childProcess.execFile = Object.assign((...all) => execFile(...all), { [promisify.custom]: (file, args, options) => (file === PS ? listed(args) : promisify(execFile)(file, args, options)) });
  syncBuiltinESMExports();
}
