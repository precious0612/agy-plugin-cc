// SPDX-License-Identifier: Apache-2.0
/** @file Runs the companion of a registered plugin root from the stable copy in the plugin data folder. */

// WHY: the hooks copy this file into the data folder, where it must report an old Node.js and load no plugin module, so it parses on Node.js 12.17.
import { createHash } from 'crypto';
import { readFileSync, realpathSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

var NODE_FLOOR = 22;
var found = process.versions.node;
var args = process.argv.slice(2);

// WHY: a non-zero exit of a `!` line aborts the whole command, so the inject form prints each error as text and exits 0.
function fail(type, message) {
  if (args.indexOf('--inject') !== -1) {
    process.stdout.write(type + ': ' + message + '\n');
    process.exitCode = 0;
    return;
  }
  if (args.indexOf('--json') !== -1) {
    process.stdout.write(JSON.stringify({ ok: false, error: { type: type, message: message } }) + '\n');
  } else {
    process.stderr.write(type + ': ' + message + '\n');
  }
  process.exitCode = 1;
}

function registeredRoot(pluginRoot) {
  var real;
  var entry;
  try {
    real = realpathSync(pluginRoot);
    var key = createHash('sha256').update(real).digest('hex').slice(0, 16);
    entry = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'roots', key + '.json'), 'utf8'));
  } catch (error) {
    return null;
  }
  return entry && entry.root === real ? real : null;
}

if (Number(found.split('.')[0]) < NODE_FLOOR) {
  fail('node_unsupported', 'The agy plugin needs Node.js ' + NODE_FLOOR + ' or later; this Node.js is ' + found + '.');
} else {
  var root = args.length > 0 ? registeredRoot(args[0]) : null;
  if (!root) {
    fail(
      'launcher_unregistered',
      'This plugin root is not registered with the stable launcher. Start a new Claude Code session or run /agy:setup, then try again.',
    );
  } else {
    var companion = join(root, 'scripts', 'agy-companion.mjs');
    // WHY: the companion reads its arguments from process.argv, so the launcher removes its own plugin-root argument first.
    process.argv = [process.argv[0], companion].concat(args.slice(1));
    import(pathToFileURL(companion).href).catch(function (error) {
      fail('launcher_unregistered', 'The companion of the registered root cannot load: ' + (error && error.message ? error.message : String(error)));
    });
  }
}
