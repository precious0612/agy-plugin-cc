---
description: Cancel an active agy job or a pending rescue ticket of this session
argument-hint: '[job-id]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_DATA}/launcher/agy-launcher.mjs" "${CLAUDE_PLUGIN_ROOT}" cancel *)
---
<!-- Adapted from a reference plugin under the Apache License 2.0; see NOTICE. Changed for the agy plugin. -->

Cancel one agy job.

Raw arguments: `$ARGUMENTS`

Rules:
- If the shell cannot find node, or node cannot find the stable launcher, tell the user to run /agy:setup.
- Run each companion line exactly as written, with no cd, pipe, redirect or prefix.
- When the output starts with `sandbox_retry`, run the same line once more, unchanged, with the sandbox disabled.
- When that output starts with `sandbox_retry` again, show it and stop.
- If the raw arguments contain a single quote, run no line. Tell the user that a job id never contains a single quote, and stop.
- Show the output verbatim.

Cancel line:

```bash
node "${CLAUDE_PLUGIN_DATA}/launcher/agy-launcher.mjs" "${CLAUDE_PLUGIN_ROOT}" cancel --state-root '${CLAUDE_PLUGIN_DATA}/state' --session '${CLAUDE_SESSION_ID}' --args '$ARGUMENTS'
```
