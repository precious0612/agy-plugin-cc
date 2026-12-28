---
description: Show the agy tasks, or how one of them stands
argument-hint: '[task id] [--wait]'
disable-model-invocation: true
allowed-tools: mcp__plugin_agy_agy__status, mcp__plugin_agy_agy__wait
---
<!-- SPDX-License-Identifier: Apache-2.0 -->

Show how the agy tasks stand.

Arguments: `$ARGUMENTS`

- Without an id, call `status` without a task. Show the entries as one table with the columns Task, Kind, Project, State, Started and Ended, newest first. Say below it when there are more tasks or records that cannot be read.
- With an id, call `status` for that task. With `--wait`, call `wait` instead, again and again, until `isOver` is true. When `warning` is not null, show it as the first line. Then show the state, the reason and the remedy, the checks that did not pass, and every open point. While it still runs, also show the stage, the tool and the file from `progress`.
- When a task is over, name `/agy:result <task id>` for its answer.
