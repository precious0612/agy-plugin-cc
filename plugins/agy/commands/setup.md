---
description: Check whether agy is ready for this plugin, and show what is missing
allowed-tools: mcp__plugin_agy_agy__describe, mcp__plugin_agy_agy__check
---
<!-- SPDX-License-Identifier: Apache-2.0 -->

Show whether this plugin can hand a task to agy here. Nothing is started, and no setting is changed.

1. When the tools of the server `agy` are missing, say that the plugin needs Node.js 22.14 or later on the PATH of Claude Code, and that `/mcp` shows why its server did not start. Then stop.
2. Call `describe` and `check`, the latter with the request `{"protocol": 1, "text": "Is agy ready?", "rights": {"read": ["./"]}}`.
3. Show in a few lines:
   - whether a task would start, and otherwise the reason and the remedy of the refusal, unchanged
   - the system, the isolation with its known limits, and how a notice reaches the user here
   - how each part of agy stands (`backend.parts`). `NOT_RUN` means that nobody has tried it, not that it fails; a small task such as `/agy:rescue Say hello.` shows it
   - which abilities can be used, and for each one what was never shown on this kind of system
   - who receives what when a task runs
   - how much room the finished tasks take
4. When the refusal has the code `sign_in_needed`, show this command and explain it: the user runs it once in a terminal of their own, signs in there with the browser and ends agy with `/quit`. The sign-in belongs to this plugin alone and leaves the usual one of agy as it is.

   ```bash
   (umask 077 && mkdir -p "${CLAUDE_PLUGIN_DATA}/agy/sign-in" && AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true AGY_CLI_DISABLE_AUTO_UPDATE=true agy --gemini_dir="${CLAUDE_PLUGIN_DATA}/agy/sign-in")
   ```

Run no command yourself: neither this one nor one that installs or updates something.
