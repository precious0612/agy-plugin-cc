# Agy plugin for Claude Code

Use the Google Antigravity CLI (`agy`) from inside Claude Code for code reviews or to delegate tasks to agy.

This plugin is for Claude Code users who want an easy way to start using agy from the workflow they already have.

## What You Get

- `/agy:review` for a normal read-only agy review
- `/agy:adversarial-review` for a steerable challenge review
- `/agy:rescue`, `/agy:transfer`, `/agy:status`, `/agy:result`, and `/agy:cancel` to delegate work, hand off sessions, and manage background jobs
- `/agy:setup` to check that agy is ready and to set the plugin defaults, the optional review gate included

## Requirements

- **The Google Antigravity CLI (`agy`) 1.5.25 or later, signed in.**
  - Jobs run under your agy sign-in and count toward its usage limits. Setup warns about an older agy, and jobs still run it.
  - Reviews, the review gate and read-only rescues run shell commands only on macOS with agy 1.5.32 or later, only while your own agy Tool Permission is `proceed-in-sandbox`, and only when no condition in [Known Limitations](#known-limitations) turns them off. Elsewhere they run without commands.
- **Node.js 22 or later**
- **Claude Code 2.1.323 or later**
- **git**, for reviews and the review gate

Tested on macOS and Linux (glibc and musl).

## Install

Add the marketplace in Claude Code:

```bash
/plugin marketplace add precious0612/agy-plugin-cc
```

To install from a local checkout instead, give the path of the repository folder:

```bash
/plugin marketplace add /path/to/agy-plugin-cc
```

Install the plugin:

```bash
/plugin install agy@precious0612-agy
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/agy:setup
```

`/agy:setup` will tell you whether agy is ready. If agy is missing, it shows the install commands, which the plugin never runs itself. Run the one for your platform.

macOS or Linux:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

macOS with Homebrew:

```bash
brew install --cask antigravity-cli
```

Windows PowerShell:

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```

If agy is installed but not signed in yet, run `agy` once in a terminal and sign in.

After install, you should see:

- the slash commands listed below
- the `agy:agy-rescue` subagent in `/agents`

One simple first run takes three commands. Send each command as its own message, because Claude Code passes the rest of a message to a slash command as its arguments.

1. Start a review in the background:

   ```bash
   /agy:review --background
   ```

2. Check its progress:

   ```bash
   /agy:status
   ```

3. Show the result when it has finished:

   ```bash
   /agy:result
   ```

## Usage

Each line in the examples below is one command. Send each command as its own message.

### `/agy:review`

Runs a normal agy review on your current work.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

`--scope auto`, the default, reviews the uncommitted changes when the working tree has them, and the branch diff against the default branch otherwise. Use `--base <ref>` for branch review against another ref, and `--scope working-tree` or `--scope branch` to pick the target. It also supports `--wait`, `--background` and `--model <model>`. Without `--wait` or `--background`, it estimates the size of the review and asks once whether to wait. It is not steerable and does not take custom focus text. Use [`/agy:adversarial-review`](#agyadversarial-review) when you want to challenge a specific decision or risk area.

Examples:

```bash
/agy:review
/agy:review --base main
/agy:review --background
```

This command is read-only for agy's file tools: its run denies file writes and MCP tools. Where read-only commands run (see [Requirements](#requirements)), agy runs shell commands in its terminal sandbox, which blocks writes to the repository; elsewhere the run denies commands. It may search the web and, where agy offers its page-read tool, read the web pages that your own `read_url` allow rules name; agy can read every repository file, ignored files included, and the file into which it saved a long tool output of the same run. The run blocks the commands that a stored agy permission would run outside that sandbox. [Known Limitations](#known-limitations) names the exceptions, such as writes to agy's temporary folder. When run in the background you can use [`/agy:status`](#agystatus) to check on the progress and [`/agy:cancel`](#agycancel) to cancel the ongoing task; Claude shows the review when it ends, where Claude Code can run the wait line in the background.

### `/agy:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/agy:review`, including `--base <ref>` for branch review. It also supports `--wait`, `--background` and `--model <model>`. Unlike `/agy:review`, it can take extra focus text after the flags.

Use it when you want:

- a review before shipping that challenges the direction, not just the code details
- review focused on design choices, tradeoffs, hidden assumptions, and alternative approaches
- pressure-testing around specific risk areas like auth, data loss, rollback, race conditions, or reliability

Examples:

```bash
/agy:adversarial-review
/agy:adversarial-review --base main challenge whether this was the right caching and retry design
/agy:adversarial-review --background look for race conditions and question the chosen approach
```

This command is read-only, with the permissions of `/agy:review`. It does not fix code.

### `/agy:rescue`

Hands a task to agy through the `agy:agy-rescue` subagent.

Use it when you want agy to:

- investigate a bug
- try a fix
- continue a previous agy task
- take a pass with another model or reasoning effort

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, `--fresh`, `--write`, `--read-only`, `--model <model>` and `--effort <low|medium|high|xhigh|max>`, all before the task text. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest finished rescue conversation of this Claude session and its linked sessions in this repo.

A rescue only reads unless the request asks for changes. Claude adds `--write` when your request itself asks for them; `--write` and `--read-only` decide it yourself. The ticket output names the outcome in its `Access:` line before the job starts.

Examples:

```bash
/agy:rescue investigate why the tests started failing
/agy:rescue fix the failing test with the smallest safe patch
/agy:rescue --write --resume apply the top fix from the last run
/agy:rescue --effort high investigate the flaky integration test
/agy:rescue --background investigate the regression
```

You can also just ask for a task to be delegated to agy:

```text
Ask agy to redesign the database connection to be more resilient.
```

Claude can also hand a task to the `agy:agy-rescue` subagent on its own, for example when it is stuck or wants a second pass. Outside `/agy:rescue`, your Claude Code permission rules and permission mode decide each call of the subagent: the request-file write and each plugin command that it runs (the ticket, the launch, each wait or status check and the result). In the default mode, Claude Code asks you before a call that no rule or earlier grant covers. An allow rule that you add for the subagent applies to the whole session.

**Notes:**

- if you do not pass `--model` or `--effort`, agy chooses its own defaults
- a rescue without `--write` runs read-only, with the permissions of `/agy:review`; that covers investigations, diagnoses, reviews, questions and requests whose intent is unclear
- a write task edits the files of your worktree in place, under your own agy settings; the plugin adds only the mode `accept-edits`, because a run without a terminal cannot ask before an edit
- your saved agy Tool Permission decides about the commands of a write task: with `request-review`, agy's default, agy refuses every command that no `command` allow rule of yours covers, and the result names the refusals; with `proceed-in-sandbox` agy runs commands unasked in its terminal sandbox; with `always-proceed` it runs them with your full rights and network
- in agy's terminal sandbox a command can write the workspace, the temporary folder, build caches and the paths of your `write_file` allow rules; network access is off except for the domains of your `read_url` allow rules, git cannot write its index, a tool under your home folder can fail, and the system folders lead the PATH; a command that a `command` or `unsandboxed` allow rule covers, a shared one included, runs outside the sandbox with your full rights and network unless a deny rule covers it; [Known Limitations](#known-limitations) names more limits
- a write task may search the web, and agy documents no permission rule for its web search; MCP calls and, where agy offers it, agy's page-read tool work in a write task only where your agy settings permit them, because print mode cannot ask you
- when agy asks for an approval that print mode cannot give, it is refused, the run can end without an answer, and the result names the denied action; an agy hook that answers `ask` can make agy refuse a web search this way, see [Known Limitations](#known-limitations)
- the [agy permissions documentation](https://antigravity.google/docs/cli/permissions) gives the rule forms; see [Common Configurations](#common-configurations) before you add a `command` rule
- your own agy rules apply to every rescue, as instructions to the model and not as a permission check: a rule that asks for your confirmation before the work can make the rescue end with a question instead of a result; give the confirmation in the request, or send your answer with `/agy:rescue --resume <your answer>`, and add `--write` when the rescue may change files
- a follow-up rescue request can continue the latest finished rescue conversation of this Claude session and its linked sessions in this repo
- a follow-up never inherits the access of the earlier run: without `--write` it reads only, also after a write task

### `/agy:transfer`

Creates a new agy conversation from the current Claude Code session and prints its resume line, `agy --conversation <id>`.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in agy.

Examples:

```bash
/agy:transfer
/agy:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
/agy:transfer --confirm <transfer-id>
```

The command writes a pending handoff file from the transcript of this session, masks secret-like values in it and shows a preview. You read the handoff file and answer once. After you confirm, the plugin seeds a new agy conversation with the handoff. When the question is unavailable, `/agy:transfer --confirm <transfer-id>` sends the previewed handoff. `--source` reads another transcript file. A repeated transfer of the same session shows the conversation that the first transfer seeded, and `--fresh` seeds a new one. The transfer renders a handoff: it is no native import, and the original turns are not visible agy turns.

### `/agy:status`

Shows running and recent agy jobs of this session and of the sessions that `/clear` linked to it.

Examples:

```bash
/agy:status
/agy:status review-abc123
/agy:status --all
```

Use it to:

- check progress on background work
- see the latest completed job
- confirm whether a task is still running

Without a job id it lists the newest 8 jobs with the start of each request, and `--all` lifts that limit and shows gate jobs too. With a job id, `--wait` waits up to `--timeout-ms` for the end of the job. Without a job id, a notice names each job of these sessions whose records the plugin cannot read, when it can still tell the session of the job. `--json` prints the report as JSON.

### `/agy:result`

Shows the final stored agy output for a finished job. It also includes the agy conversation id and the resume lines, so you can reopen that run directly in agy with `agy --conversation <id>`. `--json` prints the stored answer, the denied tool actions and, under `truncated`, any cut of the stored record.

Without a job id it shows the newest finished job of this session and of the sessions that `/clear` linked to it, but never a gate job. When a newer job ended but its end could not be recorded, the first line names that job.

`/agy:status`, `/agy:result` and `/agy:cancel` read the stored records and never start agy. Status and result also work while the plugin data folder is read-only, as inside the Claude Code sandbox, and a call for one job does not fail because of another job.

Examples:

```bash
/agy:result
/agy:result review-abc123
```

### `/agy:cancel`

Cancels an active background agy job or a pending rescue ticket. Without a job id it cancels the one active job of this session. With several active jobs, it lists them and asks for a job id.

Examples:

```bash
/agy:cancel
/agy:cancel task-abc123
```

### `/agy:setup`

Checks whether agy is installed, signed in and ready, together with Node.js, Claude Code, git, the sandbox placement and your policies. If agy is missing, it shows the install commands.

You can also use `/agy:setup` to manage the optional review gate and the plugin defaults.

Claude can also run `/agy:setup` on its own, for example when you ask whether agy is ready. A setup that Claude runs can turn the review gate of this repository on or off and change the defaults that apply to every repository: the update hold and the parallel limit. The setup report names the state of the gate for this repository.

#### Enabling review gate

Turn the gate on:

```bash
/agy:setup --enable-review-gate
```

Turn it off:

```bash
/agy:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run an agy review of Claude's edits since the last accepted gate decision of the session. If that review blocks, the stop is blocked so Claude can address the findings first, at most 3 times per session. `--review-gate-failure block|allow` decides what a failed gate run does to the Stop, and `block` is the default. Setup refuses the gate in a workspace that contains the plugin state folder.

Gate reviews have the permissions of `/agy:review`. A gate run that ends with an integrity failure without a valid verdict, such as `soft_denied` after a refused request to leave the sandbox, or with a local failure, lets Claude stop under either failure policy, and the notice names the class and the job. Availability and infrastructure failures follow the failure policy; a run with a valid verdict that started an agy subagent counts as an infrastructure failure too. A breach suspends the gate, and an abandoned run decides nothing. A gate consent given under an earlier text of the gate disclosure stays valid and runs with these permissions; the first-run notice names them once.

> [!WARNING]
> The review gate can create a long-running Claude/agy loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

#### Defaults

| Option | Effect | Default |
| --- | --- | --- |
| `--max-parallel 1-3` | The number of agy runs at one time. Extra jobs wait for a free run slot. | 3 |
| `--enable-update-hold`, `--disable-update-hold` | Holds agy's background self-update during job runs. Probes always hold it. | off |
| `--usage` | Adds agy's quota view to the setup report. | not set |
| `--json` | Prints the setup report as JSON. | not set |

## Typical Flows

### Review Before Shipping

```bash
/agy:review
```

### Hand A Problem To agy

```bash
/agy:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

Start a background review and a background rescue, each as its own message:

```bash
/agy:adversarial-review --background
```

```bash
/agy:rescue --background investigate the flaky test
```

Then check in with these commands, again one message each:

```bash
/agy:status
```

```bash
/agy:result
```

## agy Integration

The plugin runs the global `agy` binary in print mode. It uses the same agy install, sign-in and configuration that you use in a terminal: every run inherits your rules, skills, plugins, hooks and MCP servers. A write rescue runs under your own agy settings. Reviews, gate runs, read-only rescues and transfer seeds add a settings overlay that only restricts them. The plugin never passes `--dangerously-skip-permissions` or auto mode to agy.

### Common Configurations

- Reviews, gate runs and read-only rescues keep only the `read_url` rules of your agy allow list, keep your deny rules and turn your ask rules into deny rules; transfer seeds deny every documented action and keep your deny rules. Write tasks use your agy settings file as it is. To let write tasks run commands, choose the Tool Permission `proceed-in-sandbox` in agy or add `command` allow rules there; the plugin never changes that file. The shared permissions of the Antigravity app (`~/.gemini/config/config.json`) and those that agy stores for a project apply to write tasks as they are: a `command` permission there lets agy run that command outside the sandbox with your full rights. Grant only commands that can neither write, read private data, reach the network nor start other programs. Read-only jobs block these commands for their own run, see [Known Limitations](#known-limitations). The [agy permissions documentation](https://antigravity.google/docs/cli/permissions) gives the rule forms.
- `/agy:setup --enable-update-hold` keeps agy's background self-update from replacing the binary while jobs run.
- `AGYCC_AGY_PATH` names an agy binary, or a Node.js script that stands in for agy. Setup shows it as the `override` candidate.
- `AGYCC_SHORT_BOUNDS` is a test control. It holds JSON that can only shorten the supervision bounds of jobs. Leave it unset in normal use.

### Commands, Permission Rules And The Sandbox

Every command runs the program of the installed plugin version directly. Claude Code fills in the folders, so a rescue that may change files, its launch and a review look like this:

```bash
node "/home/you/.claude/plugins/cache/precious0612-agy/agy/0.1.10/scripts/agy-companion.mjs" task-ticket --state-root '/home/you/.claude/plugins/data/agy-precious0612-agy/state' --session '<session-id>' --args-file '<scratchpad>/agy-args-<suffix>.txt' --write
node "<plugin folder>/scripts/agy-companion.mjs" task --state-root '<data folder>/state' --session '<session-id>' --ticket '<job-id>'
node "<plugin folder>/scripts/agy-companion.mjs" review --state-root '<data folder>/state' --session '<session-id>' --args '--base main' --wait
```

- **`allowed-tools`.** Each command pre-approves only its own subcommands, and only for the turn that runs it. The `agy:agy-rescue` subagent pre-approves nothing.
- **Permission rules.** Claude Code checks deny rules first, then ask rules, then allow rules. The ask rule `Bash(*agy-companion.mjs" task-ticket*--write*)` makes it ask before Claude mints a ticket for a rescue that may change files. It also covers a `--write` that you type yourself: Claude repeats it on the ticket line, and the plugin refuses a request whose `--write` is missing there. The rule `Bash(*agy-companion.mjs" task *)` asks before every rescue launch instead; reviews and transfers have their own action names. Both rules start with `*`, because the path of the plugin changes with each version.
- **Sandbox.** Inside the Bash sandbox of Claude Code, `/agy:status` and `/agy:result` still answer from the stored records. A call that would start agy or change something stops there with `sandbox_retry`, names the failed check and changes nothing. The stop text and `/agy:setup` print the one `sandbox.excludedCommands` entry, `node "<plugin folder>/scripts/agy-companion.mjs" *`, that lets the calls run outside the sandbox with your full user access. Only you add it. It covers `/agy:setup` too. Where Claude Code keeps a folder for each version, the entry names that version, so replace it there after each update of the plugin; setup and a stopped call tell you when your settings still hold an entry for another version, unless they withhold the new one. The plugin shows no entry while sandboxed commands can write its own folder or a part of it.
- **Data folder.** Claude Code gives `CLAUDE_PLUGIN_DATA` to hooks, but not to the commands that Claude runs; there the variable can be missing or name another plugin. No command reads it. The command text carries the folder as `--state-root`. The plugin refuses the call when that option is missing, relative or not filled in, and when it names a link, another plugin or another Claude Code plugins folder. A seed folder for containers (`CLAUDE_CODE_PLUGIN_SEED_DIR`) works, unless that folder is itself called `plugins`.

### Updating From 0.1.6

After you update the plugin, run `/reload-plugins` or restart Claude Code, and only then run `/agy:setup`. An older session still runs the old setup, which prints the old entry. Until you reload it, it goes on with the old files, which Claude Code keeps for at least 14 days. This does not hold for a [plugin loaded in place](#known-limitations): there, run `/reload-plugins` in each open session right after the change.

Version 0.1.7 has no launcher any more. Your Claude Code settings can still name the old one, `agy-launcher.mjs` in the plugin data folder. The plugin never changes them:

- **Sandbox entry.** An entry for the launcher covers no call of this version. Add the entry that `/agy:setup` prints, and remove the old one when no older session is open.
- **Allow rules.** A rule for the launcher approves no call of this version. Remove it when no older session is open.
- **Ask and deny rules.** A rule for the launcher stops no call of this version. Add a rule for the new line, and keep a deny rule a deny rule. For example, `Bash(*agy-companion.mjs" *)` matches every command line of the plugin, and the two ask rules above match only rescues. Keep the old rule while an older session is open.

These things also work differently:

- **A rescue only reads by default.** Version 0.1.6 let a rescue change files unless the request asked only for an investigation or a review, or said that it was read-only. This version lets it change files only when the request asks for changes or you type `--write`. A follow-up such as `/agy:rescue --resume` only reads, also after a write task.
- **Write rescues follow your own agy settings.** Version 0.1.6 ran every write rescue in agy's terminal sandbox with the Tool Permission `proceed-in-sandbox`, whatever you had saved. This version adds only the mode `accept-edits`, so your saved settings decide. With `request-review`, agy's default, agy refuses every command that no `command` allow rule of yours covers, so a task that ran tests before can now end with refusals. With `always-proceed`, agy can run commands outside its sandbox with your full rights and network. Access outside the workspace that your agy settings allow applies too. To run commands in agy's sandbox as before, choose `proceed-in-sandbox` in agy; that also applies to your own agy sessions.
- **Commands and web pages in read-only jobs.** Reviews, gate runs and read-only rescues run commands only while your saved Tool Permission is `proceed-in-sandbox`; version 0.1.6 switched them off only for a saved `always-proceed`. They read only the web pages that your own `read_url` rules name; version 0.1.6 allowed every page.
- **No clean-up of agy conversations.** The setup options `--enable-conversation-cleanup` and `--disable-conversation-cleanup` are gone, and a choice that you stored earlier has no effect. The plugin deletes no agy conversation.
- **No second try outside the sandbox.** Version 0.1.6 asked Claude to run a stopped call again with the sandbox disabled. This version never asks for that. Inside the sandbox, every call that would start agy or change something stops, `/agy:setup` included; `/agy:status` and `/agy:result` still answer there.
- **Environment.** Version 0.1.6 gave agy your whole environment. This version leaves out `CLAUDECODE`, `PLUGIN_ROOT`, `PLUGIN_DATA`, every `CLAUDE_*` and `ANTHROPIC_*` variable and every `<name>_COMPANION_*` variable, where `<name>` is one word without an underscore. A test, hook or MCP server that agy starts and that needs one of them, such as your own `ANTHROPIC_API_KEY`, no longer finds it.
- **Stored command permissions.** Read-only jobs block the commands that a stored agy permission would run outside agy's sandbox, see [Known Limitations](#known-limitations).

Both versions use the same data folder: each shows the jobs of the other, leaves its running jobs alone and cancels one only when you ask. When you turn the review gate on with 0.1.7 while a session of the same repository still runs 0.1.6, that older session says once that the gate disclosure changed and then lets Claude stop without a review; run `/reload-plugins` there. The old `launcher` folder stays in the data folder. The plugin neither uses nor removes it, and you can delete it when no older session is open.

### Portable Package

`portable/agy-result-handling` is a separate package for clients of the [Agent Plugins 1.1.0 specification](https://agent-plugins.org/specification). Its one skill reads an agy result that you supply as text, as a file or as JSON, and reports the outcome, the findings, the denied actions and the gaps. It has no commands, hooks or servers and starts no agy run: that specification gives a plugin its data folder only in hooks and servers, not in a program that an agent starts from a skill, so jobs cannot run there safely. With Claude Code you do not need it, and the marketplace does not list it.

### Moving The Work Over To agy

Reviews, delegated tasks and transfers can be resumed inside agy with `agy --conversation <id>`, using the conversation id from `/agy:result` or `/agy:status`. A resumed conversation runs under your own agy settings and modes, without the read-only profile of a review.

This way you can review the agy work or continue the work there.

## FAQ

### Do I need a separate account for this plugin?

No. If you are already signed in to agy on this machine, that sign-in works here too. This plugin uses your local agy sign-in. If agy is not signed in yet, run `agy` once in a terminal and sign in. Run `/agy:setup` to check whether agy is ready.

### Does the plugin use a separate agy runtime?

No. This plugin delegates through your local agy CLI on the same machine.

That means:

- it uses the same agy install you would use directly
- it uses the same local sign-in state
- it uses the same repository checkout and machine-local environment

### Will it use the same agy config I already have?

Yes. Every run inherits your agy rules, skills, plugins, hooks and MCP servers. The plugin adds only the restrictions of reviews, gate runs, read-only rescues and transfer seeds.

## Known Limitations

Each entry states the limitation, its impact, how it shows and when it gets reassessed. The section [What leaves your machine](#what-leaves-your-machine) names further accepted residuals of the design.

### Found in live runs on agy 1.5.30

- **agy updates itself during a job.** agy's background self-update can replace the agy binary while a job runs, unless the update hold is on. Impact: the next job runs a newer agy, and a follow-up can cross versions. Shows as: a new version on the `agy` line of the result. Reassess with each agy release.
- **Mode of the heartbeat file.** The worker creates its empty `heartbeat` file with mode 0644 inside the job folder, whose mode is 0700. Impact: none while the job folder keeps mode 0700. Reassess in the next maintenance pass.
- **Log list of reviews.** The `Logs:` line of a review can name a `stderr.log` that agy did not write. Impact: one named file does not exist. Reassess in the next maintenance pass.

### Found in live runs on agy 1.5.32 and 1.6.2 on macOS

- **agy hooks that answer `ask`.** An agy `PreToolUse` hook can answer `ask` for every tool; some session monitors install such a hook. Print mode then refuses each tool that has no permission type of its own, such as the web search, the control of background tasks and the Finish step that returns a structured result, and no settings rule changes that. Impact: a search attempt can end the run without an answer, and a gate run without a valid verdict whose deciding class is then `soft_denied` lets Claude stop. Without the Finish step agy returns no structured result, so the plugin reads the review from the response text and checks it against the schema. When the denial decides the outcome, a valid review in that text ends the job `degraded`, and the gate counts the verdict under its usual rules; without one the job ends `failed`. Shows as: the denied action "WebSearch", "ManageTask" or "Finish", the class `soft_denied` when the denial decides the outcome and, for a review or an adversarial review, the notice that the review came from the response text. Live runs on agy 1.5.30 and 1.5.32 showed such refusals; on agy 1.6.2, with the hook answering `allow`, a search and a structured gate verdict worked. Remedy: when you own the hook and its `ask` guards nothing, let it answer `allow` instead; agy documents that answer as going on with its normal permission checks. Leave hooks alone that protect something. Reassess with each agy release.
- **No page reads in print mode.** agy lists its page-read tool in print mode, but the model does not get it ([agy issue 1353](https://github.com/google-antigravity/antigravity-cli/issues/1353)). Impact: no job reads a web page with that tool, also where your own rules allow it; a web search still works. Shows as: agy reports that it has no such tool. Reassess with each agy release.
- **Commands that wait for input.** agy moves a command that waits for input to a background task, and print mode cannot answer it. Impact: the job stalls until the plugin's quiet threshold (class `stalled`) or agy's print timeout (class `timeout`). A rescue then ends `failed`, or `partial` when it already produced a response or an applied write step; a review ends `degraded` when it already produced a valid review, `partial` when it produced only response text, else `failed`. The prompt rules ask agy to run only commands that finish without interactive input. Shows as: a stall stop, or the denied action "ManageTask" under an agy hook that answers `ask`. Reassess with each agy release.
- **Requests to leave the sandbox.** The prompt rules forbid agy to run or rerun a command outside the sandbox, but agy can still ask. Print mode refuses the request when no rule covers it, and the run can end without an answer. Live runs show this refusal on macOS only; no run covers Linux. An open report describes a request that agy 1.5.20 did not refuse on Windows ([agy issue 2072](https://github.com/google-antigravity/antigravity-cli/issues/2072)). Outside macOS the plugin runs commands only in write rescues. On business and enterprise accounts of agy, the plugin's own deny rule refuses it in read-only jobs. Shows as: the denied command in the result of a review or a rescue, the class `soft_denied` when the denial decides the outcome and, when print mode refused an approval in a read-only job, the notice that the job cannot give it. Reassess with each agy release.
- **Network of sandboxed commands.** Whether a `read_url` deny or ask rule binds sandboxed commands is unknown, and so is whether a sandboxed request reaches its site. Impact: read-only jobs run without commands when such a rule stands in your agy settings file or in another scope that the permissions probe shows, stored project permissions included. In write rescues a deny or ask rule may not stop a command from reaching a domain that a broader `read_url` allow rule opens. Shows as: the notice that commands stay off, in a read-only job; the case of a write rescue does not show. Reassess with each agy release.
- **Protected files.** agy protects `.env` files and the `.git` and `.vscode` folders, also inside the workspace. In print mode agy's file tools cannot open or change them without an allow rule of yours, and read-only jobs drop every allow rule except `read_url`. Impact: when agy tries it, the run can end without an answer. The prompt rules tell agy to leave these files alone, also in commands, unless a write task explicitly asks for them; read-only git commands may use `.git`, and the build and test commands of a write task may use these files where agy's sandbox lets them. Shows as: the denied action `read_file` or `write_file` and the class `inherited_config_conflict` or `soft_denied`. Reassess with each agy release.
- **Limits of agy's sandbox.** A tool under your home folder can fail in agy's sandbox, the sandbox blocks `.env` files by default, git cannot write its index there, and the system folders lead the PATH. Impact: such commands fail in write rescues and read-only jobs, for example a test that reads a `.env` file, and a system tool can take the place of your own tool of the same name. Shows as: a command failure that agy reports in its answer. Reassess with each agy release.
- **Where read-only commands run.** Reviews, gate runs and read-only rescues run commands only on macOS with agy 1.5.32 or later, only while your saved Tool Permission is `proceed-in-sandbox`, because the plugin grants no permission that you did not give, and only for a workspace that neither lies in a temporary or cache folder nor contains one, because agy's sandbox lets commands write those folders. A repository in your home folder itself contains such folders, so its jobs run without commands. Commands also stay off when the plugin cannot resolve one of these folders. Shows as: the notice that names the reason. Reassess when a live run covers another platform.

### Accepted design residuals

- **Posture gap (IT3-O2).** Jobs have no posture cap, because no verified hook input shows the posture of the session. Impact: a job can exceed the posture of the session, for example a rescue in plan mode can edit files. Reassess when a host input shows the posture (HC-4).
- **Forwarder failure (IT3-O5).** A rescue fails at ticket expiry after 10 min when nobody answers the prompt of the `agy-rescue` subagent, or when the auto-mode classifier denies its launch. Shows as: an expired ticket and no run. Reassess with the host-contract case HC-7.
- **Claude starts agy work on its own (IT1-O8, IT3-D1).** Claude can run `/agy:rescue` and `/agy:setup`, and call the `agy:agy-rescue` subagent, without a typed command: when you ask in plain words, or when it decides to hand work over. Impact: the task text and repository content go to Google, web searches and other requests of agy can reach further services, a write task edits your worktree, and a setup run can turn on the review gate of the repository or change the update hold and the parallel limit for every repository. Control: your Claude Code permission rules and permission mode decide each call of the subagent outside `/agy:rescue`. A launch ticket freezes each request for 10 min and binds it to its workspace and session lineage, but it does not show that you typed a command. Reassess with HC-7.
- **agy subagents in reviews (IT3-O9).** A review or gate run that starts an agy subagent ends `degraded`, because no evidence shows whether deny rules bind agy subagents. Writes of agy subagents outside the repository escape the drift records. Reassess with the live-contract cases LC-6 and LC-10.
- **Edits in place (IT3-O10).** Write tasks edit the worktree in place. Impact: a task can overwrite a concurrent edit by Claude or by you to the same file. Shows as: the post-write digests name the overlap after the run.
- **Writes outside the workspace (IT3-O17).** A write task runs under your own agy settings. Impact: it can write outside the workspace when these permit it, through an allow rule, access outside the workspace or the Tool Permission `always-proceed`. Shows as: the `outside_write` class or notice when a write step names the path; a higher-priority class, a cancel or a stop can take its place as the deciding class; a write by a command outside the workspace does not show. Reassess with LC-12.
- **Read-only rescue (IT3-O18).** A read-only rescue has the permissions of a review: file reads, web searches, reads of the web pages that your own `read_url` allow rules name, where agy offers its page-read tool, and, where commands run, sandboxed commands. MCP calls and agy's write tools are denied; sandboxed commands can write agy's temporary folder and build caches. Repository MCP servers still start, and an agy subagent fails the task only after it ran.
- **Hook writes in read-only jobs (IT3-O20).** Writes by repository or user hooks, escaped processes and unknown tools, during a review, gate run or read-only rescue, show only as other changes when the drift records detect them; writes outside the workspace do not show. Reassess with LC-12.
- **Survivors of a dead worker (IT3-O21).** Tool processes of a worker that died can keep running. The plugin lists them in `reap-drain.json` and in `/agy:status`, and signals none of them. Reassess with LC-10.
- **Cancel and read-only checks (IT3-O23).** A cancelled job shows `cancelled` at once. A read-only violation that ends a cancelled run shows only as a qualification, not as the job state.
- **Print mode for write tasks (IT4-O1).** No write task uses ACP, so write tasks get no protocol cancel and no permission relay. Reassess when an ACP channel for permission requests exists.
- **ACP only on verified versions (IT4-O2).** ACP stays off on every agy version that the live-contract suite has not verified, and all jobs run in print mode.
- **Output-format rules (IT4-O4).** A rule that changes agy's output format ends the job as `schema_invalid`, with the rule files as candidates, not as a conflict.
- **Saved Tool Permission values (IT4-O7).** Reviews, gate runs and read-only rescues accept every saved value except `strict`, and their deny rules still block agy's write tools. They run commands only under a saved `proceed-in-sandbox`; every other value turns their commands off. A write task stops before the prompt with the conflict K4 when agy reports `strict` at its start, because print mode cannot answer the questions of that mode.
- **Permissions probe of tasks (IT4-O10).** Write tasks skip the `/permissions` probe, and so does a read-only rescue whose commands are off before the probe. Ask and deny rules of the project and shared scopes stay candidates in their conflicts.
- **Linked configuration files (IT4-O20).** The reader of your agy configuration follows user-scope links to regular files. A real-path check and the file-access trace bound the files that it opens, not the static path list.
- **Repository hook allow (IT2-O5).** Whether a repository `PreToolUse` hook can allow an action that the review profile denies is unknown. A repository hook can allow or rewrite a tool call during a review. Reassess with the live review canary.
- **Stored command permissions in read-only jobs.** agy can store a permission for a command, in the shared settings of the Antigravity app or for a project. Such a permission lets agy run the command outside its sandbox with your full rights. A review, gate run or read-only rescue therefore blocks the commands of these permissions for its own run and leaves your settings files as they are. Impact: these commands are off inside the sandbox too. The job runs no commands at all when such a permission covers every command, when the plugin cannot read its form, when the permissions probe does not show the project permissions although agy's projects folder holds a `.json` file or cannot be read, when it does not show the shared ones although their file holds a command permission or cannot be read, when it does not confirm every block, or when another stored command permission appears during the check. A permission that agy gains between the last probe and the run stays unseen, and agy's output does not mark a run outside the sandbox. Shows as: a notice in the result with the number of these permissions and, where it can name them, up to 10 of their program names, or with the reason why commands stay off. Reassess when agy can start a run without its stored permissions.
- **Probes in the repository.** When the agy folder `~/.gemini/config/projects` holds a `.json` file for any project, or the plugin cannot read that folder, the permissions probes of a read-only job with sandboxed commands run in the repository instead of an empty folder. Impact: hooks and MCP servers of the repository can start with your rights before the prompt is sent. This does not show. Reassess when agy can report the permissions of a project from another folder.
- **Waiting for a run slot.** When the worker of a job died and the plugin cannot tell whether its agy process still runs, that job keeps its run slot, its write slot and its conversation. When damaged job records are the reason, this ends once the last sign of life of the worker is older than the longest run time of that kind of job (6 to 60 minutes). Impact: another job can wait until its own time limit, and a follow-up in that conversation is refused, also when that process has ended in the meantime. Shows as: a job that stays in the phase `waiting-for-slot`. Reassess on a report.
- **Result files that cannot be read.** When the worker of a job has ended and its `result.json` cannot be read, the plugin looks again after 15 seconds, or after 5 seconds when you cancelled the job, and then closes the job. Impact: a result that becomes readable only later does not show in the plugin. Shows as: `failed (result_unreadable)`. Control: open `result.json` in the job folder; the plugin leaves the file as it is. Reassess on a report.
- **Keys of the vendor of Claude Code.** agy receives no `ANTHROPIC_*` variable, because the credential of the Claude Code session can stand there. Impact: a test, a hook or an MCP server that agy starts does not find an API key of that vendor, even when you set it for your own program. Shows as: the error of that program. Reassess if users need it.
- **Hosts without a Bash tool.** The command texts hold Bash lines. A host that offers only PowerShell is not supported, and Windows is unverified. Reassess when a Windows run exists.
- **Plugin loaded in place.** With `--plugin-dir`, or from a marketplace that you added from a local path, Claude Code loads the plugin from its own folder and keeps no folder per version. Impact: after a change of that folder, an open session goes on with the old command texts and the new program. Control: run `/reload-plugins` in each open session after the change. Reassess when Claude Code changes how it loads such plugins.
- **Unreported reads of commands.** Commands read environment values and mounted files outside the repository, such as system folders, and the plugin does not report those reads. Impact: such content can reach the agy conversation. Reassess when agy reports command file access.
- **Temporary-folder and build-cache writes in read-only jobs.** Sandboxed commands of reviews, gate runs and read-only rescues can write agy's temporary folder and build caches. Impact: such files can stay after the job. Reassess with each agy release.
- **Live web access.** agy may search the live web, and a URL that agy requests, with its page-read tool or with a command, can reach its site. agy documents no permission rule for its web search, so do not rely on your `read_url` rules to limit searches. Control: the prompt rules allow only public search terms. Reassess when agy offers a cached search or a permission rule for searches.
- **MCP in read-only jobs.** MCP calls stay denied, because the plugin cannot verify which MCP tools only read. Repository MCP servers still start. Reassess when agy marks read-only MCP tools.
- **No web rule in write tasks.** Write tasks may search the web. agy's page-read tool, where agy offers it, works there only where your agy settings permit it, through a `read_url` allow rule or the Tool Permission `always-proceed`; the network of commands follows your Tool Permission, the rules of agy's sandbox and your `command` and `unsandboxed` allow rules, shared grants included. Reassess when the plugin can confine the command network of write tasks to a web rule.
- **Later agy versions.** Read-only commands rely on the sandbox behaviour of agy 1.5.32 and 1.6.2 in later versions too. Reassess when a live run shows otherwise.
- **Changes made by commands.** The plugin never attributes a file change to the command that made it. When the drift records detect a workspace change, it shows as an other change, or as an overlap when an attributed write step named the same path. A change outside the workspace does not show. The plugin rolls nothing back after a refused, failed or cancelled run. Reassess when agy reports the file effects of commands.

### Deferred review findings

- **Args files without a start record.** When hooks are off by policy or the SessionStart input is unread, `/agy:adversarial-review`, `/agy:rescue`, the `agy:agy-rescue` subagent and `/agy:transfer` refuse an args file in the session scratchpad. Shows as: `usage_error`. Reassess with the host-contract suite.
- **Host sleep and the hard caps.** The backstop and the class cap count wall time, host sleep included. Shows as: a `timeout` after a recorded suspension. Reassess after the first user reports.
- **Partial clones.** The read-only git calls of a review can make git fetch missing objects from the remote of the repository, with your git credentials. Impact: network traffic to that remote during a review. Reassess if users ask for an offline guarantee.
- **Unchecked record reads.** Some reads in the reaper (requests, cancel records, leases, the process ledger and the stop reports), the live-entry reader and the ticket launch do not use the checked readers (no link follow, regular file, size bound). The state folder has mode 0700 and an owner check. Reassess in the next maintenance pass.
- **Drift-list cut.** Review, gate and transfer results keep at most 100 paths per drift list, and rescue results keep at most 1,000 other changes. Impact: a changed path beyond the cut gets no "changed while the job ran" note. Shows as: stored counts above the listed paths. Reassess with use on large repositories.
- **Transfer turn selection.** A large turn after the end marker of the transfer command shrinks the selected window, and the gap report names the budget. Impact: fewer earlier turns reach the seed than the budget allows. Reassess with real transfers.
- **Copies of sent text.** Review and rescue job folders keep `prompt.ndjson`, the text sent to agy, until retention removes the folder. Gate and seed job folders drop it when the job ends. Reassess with the retention review.
- **Windows CREATOR OWNER.** The Windows check of the state folder treats a CREATOR OWNER entry as foreign and refuses such a folder with a fixed notice. Reassess on a Windows report.
- **SessionStart race.** A rare missing start record remains under concurrent cleanup of stale entries. Reassess with the host-contract suite.
- **Stale /clear pairing.** Two degraded hook entries of one host within 10 s can link a stale half. Impact: a wrong session link. Reassess with HC-14.
- **Process-group reuse.** When a recorded agy tool group dies, an unrelated program reuses its id and that new group loses its leader, the cleanup can signal the unrelated group. The plugin checks the process identity before every other signal. Reassess on a report.
- **Cancel during agy's startup.** A cancel during agy's startup can end labelled `network_error` or `auth_required` when agy printed startup evidence first. A cancel during a hung permissions probe takes effect when the probe bound ends, after about 33 s. The run stops in both cases. Reassess with the live-contract suite.
- **Anchoring of `/path` rules.** The plugin anchors `/path` Edit rules of project and local settings at the repository root. Claude Code anchors them at the primary working folder of the session. Both folders are the same in a normal session. Reassess with the host-contract suite.
- **Tool processes on a busy host.** The worker dates a tool step by the time it reads the step's event, and it allows 100 ms for the pipe. On a heavily loaded host the read can lag longer, so a tool process that starts at once counts as early. Impact: a command that stays silent past the quiet threshold does not hold the run, which then ends `stalled`. Shows as: a stall stop of a silent long command on a busy host. Reassess on a report.

### Cases that the suite does not cover yet

- Status views, gate verdicts and gate results do not show the denial sources. Result views do not show the WAITING line or the conflicting part.
- The `agy --version` and `agy --help` probes run in the process group of the caller.
- Setup builds no policy-matrix messages and collects no probe durations.
- No local test run uses Node.js 22. CI runs Node.js 22 and 24.
- The suite has no audit of every write of the plugin.

### Not verified yet

- An isolated test on Claude Code 2.1.358 for macOS covers every command line in the command and agent files, with stand-ins for the model service and for the plugin's program. In that test, the `allowed-tools` rules of each command approved its own lines. The other checks used sample lines only. The ask rule for `--write` above and an ask or deny rule `Bash(node *)` stopped a line. The exact sandbox entry took the status line outside the sandbox. With `NODE_OPTIONS` or `AGYCC_AGY_PATH` in front of the status line, the `allowed-tools` rule did not approve it, and it stayed inside the sandbox.
- A second test loaded the plugin from a throwaway installation, with the fake agy. Status, result with no job, and setup with the sandbox on and its exclusion entry worked there. This held in a plain installation, with a linked configuration folder, with spaces and non-ASCII characters in the path and from a seed folder.
- Of the host-contract suite, these tests cover only parts of HC-1; HC-2 to HC-15 have not run. No such test covers Linux, Windows or auto mode.
- Versions 0.1.6 and 0.1.7 ran side by side on one data folder, with the fake agy on macOS. No test covers an update of the plugin under an open Claude Code session.
- The live-contract suite (LC-1 to LC-18) has not run. Live runs on agy 1.5.26 and 1.5.30 cover setup, a review, an adversarial review, a write task, a cancel, status and result. A design-phase live run on agy 1.5.25 covers the terminal sandbox of a write task. Live runs on agy 1.5.32 on macOS cover the default write sandbox, the sandboxed commands of read-only jobs and a review; in them, agy's sandbox proxy answered commands with HTTP 403 without a `read_url` allow rule and with HTTP 502 for an allowed and a denied domain alike under `read_url(*)`. Live runs on agy 1.6.2 on macOS cover a read-only rescue with a web search and a git command, a write rescue that creates a script and runs it in the sandbox, a gate run with a structured verdict, blocked writes of read-only commands to the repository, an allowed write to the temporary folder and a refused request to leave the sandbox. No live run shows a page read under `read_url(*)`, a transfer on agy 1.5.32 or later, a job with these permission profiles on Linux, or whether a `read_url` deny rule binds sandboxed commands. All these runs used earlier permission profiles: no live run covers write tasks under your own Tool Permission or read-only jobs without the plugin rule `read_url(*)`. No live run covers agy 1.6.4 or later, the way agy prints a saved web rule in its permission report, or the block of stored command permissions in a job of this plugin. Single commands on agy 1.5.32 showed that a stored permission runs its command outside the sandbox and that a deny rule for one command takes hold.
- No client of the Agent Plugins specification has loaded the portable package. The suite checks its manifest, its discovery and the claims of its skill against rendered results.
- Synthetic fixtures stand in for lost recordings: SP-05, SP-07, SP-09 and the texts of an unknown conversation, a resume notice, the second-driver advisory, sign-in and billing.
- The mode-fallback signal stays false until a live run records agy's mode-fallback text.
- The tool names of agy subagent fan-out (`invoke_subagent`, `browser_subagent`) come from the tool list of the init event.
- The ACP initialize request of setup has no recorded source. No job uses ACP.

## Development

- `npm test` runs the suite in two steps: the parallel suite, then the latency budgets and the stress tests one at a time.
- `claude plugin validate --strict plugins/agy` checks the plugin, and `claude plugin validate --strict .` checks the marketplace.
- Run the suite from a checkout outside temporary and cache folders. The command-mode tests need a workspace where read-only commands can run.
- The tests never start a real agy. `tests/agy-guard.mjs` points `AGYCC_AGY_PATH` at the fake agy in `tests/fake-agy/` for every test process.
- CI runs the suite on Linux with Node.js 22 and 24, and in an Alpine Linux (musl) container with Node.js 22. macOS runs the same suite locally.
- Some supervision tests measure real process timing, so they can fail on a heavily loaded host. Run such a test file alone to check it.
- The plugin has no runtime dependencies.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).


## What leaves your machine

Every job sends its input to the Google Antigravity service through agy. The plugin itself opens no network connection: every byte that leaves goes through agy, or through a tool, hook or MCP server that agy starts.

| Job class | The plugin puts into the run | agy can add during the run | Consent point | Stays on this machine |
| --- | --- | --- | --- | --- |
| review, adversarial review | The rubric and the git context of the target: inline up to 2 files and 256 KiB, else as context files. Untracked text files up to 24 KiB. The focus text of an adversarial review. The patches go unmasked. The prompt rules of the job. | Repository files that agy reads, ignored files included; your and the repository's rules, skills and MCP tool lists; web searches and their results; the URLs and the content of the pages that agy reads; command output, environment values and files outside the repository that commands read, and the network requests of commands. | your `/agy:review` or `/agy:adversarial-review` | The agy conversation; the job folder, with tool output and web content, within the retention bounds. |
| rescue | The task text or the fixed follow-up text, after the prompt rules of the job. | A read-only rescue: as for a review. A write rescue, as your own agy settings allow: repository files that agy reads, ignored files included; your and the repository's customizations; command output, environment values and files outside the repository that commands read; the network requests of commands, in full where your settings run them outside agy's sandbox; web searches and their results; web page reads and page content; MCP calls; subagent work. | `/agy:rescue` or the `agy:agy-rescue` subagent, started by you or by Claude without a typed command, under your Claude Code permission rules | The agy conversation, a resume target; the edits in the worktree; the job folder, with tool output and web content. |
| gate run | The gate prompt, the window patches unmasked, Claude's last message masked and cut to 16 KiB, and the earlier findings. The prompt rules of the job. | As for a review. | `/agy:setup --enable-review-gate` in that repository, run by you or by Claude, bound to a version of the gate disclosure that this plugin accepts | One agy conversation per reviewed Stop; the job folder, with tool output and web content, for 7 days, without the message and the prompt. |
| transfer seed | The pending handoff file: masked user and assistant text, tool names and paths. | Your and the repository's customizations. The profile denies every permission action that agy documents. A step outside them, such as a web search, fails the seed only after it ran. | the confirm of a transfer preview | The seeded agy conversation, a resume target; the ledger record. |
| permissions probes of each review, gate and seed job, and of a read-only rescue whose commands are on before the probe | The `/permissions` literal and no repository content. | The sign-in and configuration calls of an agy start. Where the agy folder `~/.gemini/config/projects` holds a `.json` file for any project, or the plugin cannot read that folder, the probes of a read-only job with sandboxed commands run in the repository, so its hooks and MCP servers can start there before the prompt. | the consent point of its job | The masked probe log; the overlay and probe records of the job folder, which hold your agy permission rules. |
| setup probes | `agy models`, and `agy usage --json` on request, without a model turn. | The sign-in, the model list and the quota view. | `/agy:setup`, run by you or by Claude | The installation cache. |

- agy sends its turns to the Google Antigravity service, where they become Antigravity Interactions. Google records and stores user data, interaction data, related metadata and feedback as Interactions while the service runs. Google may use Interactions to improve its products and machine-learning technologies, and its employees and contractors may review them. The terms ask users not to submit confidential data. With Telemetry off, Google still uses the data to provide the service, to process feedback and to keep Antigravity safe. A third-party model applies the terms of that model. The terms state no retention period; you request deletion of Interactions by e-mail to Antigravity support. Google's general policy names about 2 months for a deletion and up to 6 months in backups; whether it covers Interactions is an interpretation. The enterprise tier falls under the Google Cloud Terms of Service, which state that Google trains no model on the prompts, code and transcripts of that tier; the statement covers the Antigravity enterprise tier, not the CLI alone. That everything in the model context reaches the service is an interpretation of the terms.
- Every run inherits your rules, skills, plugins, hooks and MCP servers. Your hooks fire from the first user event on.
- Reviews, gate runs and transfer seeds load every repository customization. Repository hooks, repository MCP server commands and the hooks and MCP servers of repository plugins run with your rights.
- Whether a repository hook receives the prompt or the handoff text is undocumented.
- Reviews and gate runs can read every repository file, ignored files included. A committed link can lead a review outside the repository, and the plugin fails the review only after agy read the file.
- Reviews, gate runs and rescues may search the web. A search query reaches the search service that agy uses, and agy documents no permission rule for searches, so do not rely on your `read_url` rules to limit them. Reviews, gate runs and read-only rescues may also read the web pages that your own `read_url` allow rules name; the plugin adds no web rule. Your own `read_url` deny and ask rules apply there as deny rules. A URL that agy requests can reach its site. Search results and the content of a page that agy reads enter the agy conversation. An agy hook that answers `ask` can make agy refuse a search, and the run can then end without an answer.
- Reviews, gate runs and read-only rescues run commands only on macOS with agy 1.5.32 or later, and only while your saved agy Tool Permission is `proceed-in-sandbox`, so that agy itself runs them unasked in its terminal sandbox; the plugin adds no such permission. They run none when the workspace lies in or contains a temporary or cache folder, the plugin cannot resolve such a folder, or a `read_url` deny or ask rule stands in your agy settings file or in another scope that the permissions probe shows. Sandboxed commands cannot write the repository; they can write agy's temporary folder and build caches, and they read environment values and mounted files outside the repository without a report. Your `read_url` allow rules open their domains to these commands, so their requests can carry what they read to those sites. agy can store permissions for commands, in the shared settings of the Antigravity app or for a project, and such a permission lets agy run its command outside the sandbox with your full rights. A read-only job blocks the commands of these permissions for its own run, inside the sandbox too, and changes no settings file. Its result gives their number and names their programs where it can. When a permission covers every command, or the plugin cannot confirm the block, the job runs no commands at all. A permission that agy gains between the last probe and the run stays unseen. The system folders lead the PATH of agy in these runs, so a system tool can take the place of your own tool of the same name.
- A workspace that contains the plugin state folder exposes it to reviews. Setup refuses the gate there.
- Inside the Claude Code sandbox, `/agy:status` and `/agy:result` still answer from the stored records. A call that would start agy or change something stops there, names the failed check and changes nothing; the plugin never asks Claude to leave the sandbox. The optional exclusion entry, which only you add, runs the calls of one plugin version outside the sandbox with your full user access. A user exclusion entry for a plugin folder in a sandbox-writable folder runs a companion that sandboxed commands can rewrite outside the sandbox. The check for such folders misses folders added with `--add-dir` and the temporary folder of the sandbox.
- The accepted rescue residuals cross the sandbox with the exclusion entry.
- The transfer consent is a policy gate, not a security boundary. Inside the transfer turn, Claude can run the confirm line without asking.
- Gate runs start from the Stop hook outside the Claude Code sandbox.
- A settings rule in a source that the plugin cannot read can grant writes to the plugin data folder unseen. So can a folder added with `--add-dir` or `/add-dir`.
- agy and its MCP servers, hooks and tool commands receive your environment, with your own secrets in it, but not what belongs to the Claude Code session and its plugins: every `CLAUDE_*` variable, the plugin folders, the `<name>_COMPANION_*` variables that other plugins export, where `<name>` is one word without an underscore, and every variable of the vendor of Claude Code, its API keys included. agy receives none of these keys, even when you set one for your own programs, so a test or an MCP server that needs one does not find it in a run. Over SSH, agy receives SSH_TTY and the other SSH variables, with an unverified effect on sign-in.
- Write rescues run under your own agy settings; the plugin adds only the mode `accept-edits`, because a run without a terminal cannot ask before an edit. Your Tool Permission therefore decides about commands. With `request-review` agy refuses every command that no allow rule of yours covers, and the result names the refusals. With `proceed-in-sandbox` commands run in the terminal sandbox of agy: they can write the workspace, the temporary folder, build caches and the paths of your `write_file` allow rules; they read environment values and mounted files outside the repository without a report; the system folders lead the PATH of agy, so a system tool can take the place of your own tool of the same name; git cannot write its index; network access is off except for the domains of your `read_url` allow rules, and a `read_url` deny or ask rule may not stop a command from reaching a domain that a broader `read_url` allow rule opens. With `always-proceed`, or where a `command` or `unsandboxed` allow rule, a shared grant included, covers a command and no deny rule does, it runs outside the sandbox with your full rights and network, and its output does not mark such a run.
- The inline read of untracked files keeps a race window: a file can change between the check and the read.
- Each job reports its billing route and its token usage. Under AI credits the payment source can stay unknown. Each gate run costs one to three permissions probes and one agy turn.
- A Node.js line past its end of life gets no fixes. A Node.js older than 12.17 cannot parse the entry guard.
- Every agy start, probes included, can rewrite the key order of agy's settings file and write caches under `~/.gemini`.
- Community plugins in `plugins/agy/` folders can use the same `/agy:` namespace.
- Plugin runs become the newest conversations of the repository folder. `agy --continue` there can resume a plugin conversation.
- The gate reviews the edits since its last accepted decision per session. Older hunks of a changed file, your edits between turns and edits of other sessions in the worktree can enter the window. Files that repository hooks write during plugin jobs enter it with a flag. A gated Stop without a turn mark reviews every uncommitted change: the first one, a fork, an unread start, a cleared session without a link or without a predecessor mark, a resumed or compacted session without a mark and a session that ran before another session enabled the gate. Unreviewed edits survive /clear through the link of the two sessions.
- After a block, the gate lets Claude stop at the continuation and reviews the edit and its fix at the next gated Stop. Another plugin's Stop hook blocks independently.
- A /clear restarts the block budget and the breaker of the gate, because both count per session.
- A profile breach suspends the gate of the workspace until setup enables it again.
- Reviews and gate runs send their patches as they are, so secret-like values in them stay unmasked.
- The gate sends Claude's last message, which can quote files from outside the repository. Redaction masks only secret-like values in it.
- An import of this plugin into Antigravity runs its hooks there with an unverified behaviour, the JSON answer included. When the import keeps the hook arguments and substitutes the plugin folder, each hook entry answers with `{}`. Otherwise each hook is expected to fail without printing JSON.
- Transfer reads the Claude Code transcript of the session, outside the repository, as its consented source. The handoff can quote files from outside the repository, and redaction masks only secret-like values in it.
- Transfer renders a handoff. It is no native import, and the original turns are not visible agy turns.
- Redaction can miss secrets. The preview shows the counts, and the pending handoff file shows every byte.
- The handoff can miss the newest turns, because Claude Code writes the transcript asynchronously. Two concurrent resumes of one session can lose messages.
- The seeded conversation runs under your own agy settings and modes when you resume it.
- The seed profile denies every permission action that agy documents. A step outside them, such as a web search, fails the seed only after it ran.
- agy keeps every saved conversation since version 1.5.15, without a documented local retention, and its log files have no documented retention. The plugin never deletes an agy conversation.
- Your own agy session can drive a conversation that a plugin job drives. agy then shows only a non-blocking advisory. The plugin's resume lines invite such a session.
- After a worker dies, a surviving agy process of a write task keeps only the conversation lease. A new write task can then run beside it, and the survivor runs outside the run budget.
- A writer with your rights can forge a /clear link record, which widens the job filter of one session.
- A host that runs several sessions in one process can link the wrong session after a lost end half. A cancel without an id can then reach a job of that session.
- A /clear without a link shows the earlier session's active jobs in the other-session line. Its finished jobs show only as a count with the 3 newest ids.
- A version-manager shim that runs node as its child can leave every /clear without a link.
- A fork starts without a lineage, so the jobs of its parent session need explicit ids.
- The plugin keeps the newest 50 job folders per workspace for at most 30 days and the newest 20 gate job folders for at most 7 days, and all finished job folders within 512 MiB. It applies these limits, and the times below for transfer records, only when it starts a job, on a transfer call and on `/agy:setup`, so an older file can stay until then. A job start or a transfer applies the age and count limits to its own workspace only, and `/agy:setup` applies them to every workspace. The limits also remove a finished job whose result nobody opened. A job with no recorded end, a job whose records the plugin cannot read and a job that may still have a running process stay beyond them. While the plugin cannot read its live index or a lease record, the limits remove no job folder. Pending transfer files last 30 minutes, consent records 30 days and ledger records the newest two per session and workspace for at most 90 days. Gate and seed job folders drop their copies of sent text when the job ends. Review and rescue job folders keep the sent text until retention removes the folder. Raw agy logs become bounded, masked copies.
- The plugin sends no telemetry of its own. agy's Telemetry setting governs agy, and the plugin never changes it.

Catalogue version: 1cc08157fdea22c9.

Google is a trademark of Google LLC, and Google Antigravity is a Google product. This plugin is an independent project and is not endorsed by, sponsored by, or affiliated with Google.
