// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Guards the session lifecycle hook entry with the host check and the Node.js version check. */

// WHY: this guard must parse on Node.js 12.17 to report an old Node.js, so it avoids optional chaining, `??` and top-level await.
var NODE_FLOOR = 22;
var found = process.versions.node;
var event = process.argv[2];
var env = process.env;

function startupNotice() {
  var chunks = [];
  var settled = false;
  function settle() {
    if (settled) return;
    settled = true;
    var input = {};
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      input = {};
    }
    if (input && input.source === 'startup') {
      var text = 'node_unsupported: the agy plugin needs Node.js ' + NODE_FLOOR + ' or later; this Node.js is ' + found + '.';
      process.stdout.write(JSON.stringify({ systemMessage: text }) + '\n');
    }
    process.stdin.destroy();
  }
  process.stdin.on('data', function (chunk) {
    chunks.push(chunk);
  });
  process.stdin.on('end', settle);
  process.stdin.on('error', settle);
  setTimeout(settle, 1000).unref();
}

// WHY: a foreign host or a delegated agy run must get a JSON object and no side effect.
if (!env.CLAUDE_PLUGIN_ROOT || !env.CLAUDE_PLUGIN_DATA || env.AGYCC_DELEGATED) {
  process.stdout.write('{}\n');
} else if (Number(found.split('.')[0]) < NODE_FLOOR) {
  if (event === 'SessionStart') startupNotice();
} else {
  import('./lib/session-hook.mjs')
    .then(function (hook) {
      return hook.runSessionHook(event, env);
    })
    .then(
      function (output) {
        if (output) process.stdout.write(output);
      },
      function (error) {
        process.stderr.write('agy session hook: ' + (error && error.message ? error.message : String(error)) + '\n');
      },
    );
}
