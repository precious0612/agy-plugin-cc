// SPDX-License-Identifier: Apache-2.0
// Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin.
/** @file Guards the Stop hook entry with the Node.js version check and the host check. */

// WHY: this guard must parse on Node.js 12.17 to report an old Node.js, so it avoids optional chaining, `??` and top-level await.
var NODE_FLOOR = 22;
var env = process.env;
// WHY: below the floor the entry prints nothing, so the host stops without a decision.
var supported = Number(process.versions.node.split('.')[0]) >= NODE_FLOOR;

// WHY: a foreign host or a delegated agy run must get a JSON object and no side effect.
if (supported && (!env.CLAUDE_PLUGIN_ROOT || !env.CLAUDE_PLUGIN_DATA || env.AGYCC_DELEGATED)) {
  process.stdout.write('{}\n');
} else if (supported) {
  import('./lib/stop-hook.mjs')
    .then(function (hook) {
      return hook.runStopHook(env);
    })
    .then(
      function (output) {
        if (output.stdout) process.stdout.write(output.stdout);
        if (output.stderr) process.stderr.write(output.stderr);
      },
      function (error) {
        // WHY: the gate modules may be what failed, so this notice of an internal error needs no import; Claude then stops without a review.
        var name = error && error.name && error.name !== 'Error' ? String(error.name) : 'stop_hook';
        var label = name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) || 'stop_hook';
        process.stdout.write(JSON.stringify({ systemMessage: 'agy review gate: internal error (' + label + '). Claude stops without a review.' }) + '\n');
        process.stderr.write('agy stop hook: ' + (error && error.message ? error.message : String(error)) + '\n');
      },
    );
}
