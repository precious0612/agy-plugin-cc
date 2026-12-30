---
description: Cancel an active agy job or a pending rescue ticket of this session
argument-hint: '[job-id] [--json]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" cancel *)
---
<!-- Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin. -->

Cancel one agy job.

Raw arguments: `$ARGUMENTS`

Rules:
- If the shell cannot find node, tell the user to run /agy:setup. If node cannot find the companion script, tell the user to start a new Claude Code session, because the plugin was updated or removed.
- Run each companion line exactly as written, with no cd, pipe, redirect or prefix.
- When an output starts with `sandbox_retry`, show it and stop. Do not run the line again, and never with the sandbox disabled: that choice belongs to the user's own settings.
- If the raw arguments contain a single quote, run no line. Tell the user that a job id never contains a single quote, and stop.
- Show the output verbatim.

Cancel line:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" cancel --state-root '${CLAUDE_PLUGIN_DATA}/state' --session '${CLAUDE_SESSION_ID}' --args '$ARGUMENTS'
```
