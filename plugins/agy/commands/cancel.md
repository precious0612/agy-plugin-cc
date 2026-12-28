---
description: Cancel an agy task that is at work
argument-hint: '[task id]'
disable-model-invocation: true
allowed-tools: mcp__plugin_agy_agy__cancel, mcp__plugin_agy_agy__status, mcp__plugin_agy_agy__wait
---
<!-- SPDX-License-Identifier: Apache-2.0 -->

Cancel one agy task.

Arguments: `$ARGUMENTS`

1. Without an id, call `status` without a task. When exactly one task of this project is running, take it. Otherwise show the running ones and ask which one is meant.
2. Call `cancel` for the task once.
3. Call `wait` for it, and show how it ended. When `warning` is not null, show it as the first line. A cancel is only a request until the state is `cancelled`.
