// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Starts the companion CLI once the running Node.js meets the version floor. */

// WHY: this guard must parse on Node.js 12.17 to report an old Node.js, so it avoids optional chaining, `??` and top-level await.
var NODE_FLOOR = 22;
var found = process.versions.node;
var argv = process.argv.slice(2);

// WHY: a non-zero exit of a `!` line aborts the whole command, so the inject form prints each error as text and exits 0.
function fail(type, message) {
  if (argv.indexOf('--inject') !== -1) {
    process.stdout.write(type + ': ' + message + '\n');
    process.exitCode = 0;
    return;
  }
  if (argv.indexOf('--json') !== -1) {
    process.stdout.write(JSON.stringify({ ok: false, error: { type: type, message: message } }) + '\n');
  } else {
    process.stderr.write(type + ': ' + message + '\n');
  }
  process.exitCode = 1;
}

if (Number(found.split('.')[0]) < NODE_FLOOR) {
  fail('node_unsupported', 'The agy plugin needs Node.js ' + NODE_FLOOR + ' or later; this Node.js is ' + found + '.');
} else {
  import('./lib/companion.mjs')
    .then(function (companion) {
      return companion.main(argv);
    })
    .then(
      function (code) {
        process.exitCode = code;
      },
      function (error) {
        fail('internal_error', error && error.stack ? error.stack : String(error));
      },
    );
}
