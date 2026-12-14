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

This command is read-only. Its agy run denies file writes, commands, MCP tools and web access, and agy can read every repository file, ignored files included. When run in the background you can use [`/agy:status`](#agystatus) to check on the progress and [`/agy:cancel`](#agycancel) to cancel the ongoing task.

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

This command is read-only. It does not fix code.

### `/agy:rescue`

Hands a task to agy through the `agy:agy-rescue` subagent.

Use it when you want agy to:

- investigate a bug
- try a fix
- continue a previous agy task
- take a pass with another model or reasoning effort

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, `--fresh`, `--model <model>`, `--effort <low|medium|high|xhigh|max>` and `--terminal-sandbox`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue conversation for this repo.

Examples:

```bash
/agy:rescue investigate why the tests started failing
/agy:rescue fix the failing test with the smallest safe patch
/agy:rescue --resume apply the top fix from the last run
/agy:rescue --effort high investigate the flaky integration test
/agy:rescue --background investigate the regression
/agy:rescue --terminal-sandbox run the unit tests and fix the first failure
```

You can also just ask for a task to be delegated to agy:

```text
Ask agy to redesign the database connection to be more resilient.
```

Claude can also hand a task to the `agy:agy-rescue` subagent on its own, for example when it is stuck or wants a second pass. Outside `/agy:rescue`, your Claude Code permission rules and permission mode decide each call of the subagent: the request-file write and each plugin command that it runs (the ticket, the launch, each wait or status check, each sandbox retry and the result). In the default mode, Claude Code asks you before a call that no rule or earlier grant covers. An allow rule that you add for the subagent applies to the whole session.

**Notes:**

- if you do not pass `--model` or `--effort`, agy chooses its own defaults
- a request for investigation, diagnosis, review or research alone runs read-only: agy runs no command and fetches no web page
- every other request runs as a write task: agy edits the files of your worktree in place, and it runs commands, web fetches and MCP calls only where your agy allow rules permit them, because print mode cannot ask you
- on agy 1.5.30 the first refused command ends the run, and the result names the denied action and the rule form that allows it, such as `command(<target>)`
- to let write tasks run commands, add allow rules for the commands that you accept to `permissions.allow` in your agy settings, for example `"command(git status)"` or `"command(regex:npm run (build|lint|test))"`; the [agy permissions documentation](https://antigravity.google/docs/cli/permissions) gives the rule forms
- `--terminal-sandbox` runs the commands of a write task in agy's terminal sandbox, where network access is denied, git cannot write its index and a tool under your home folder can fail
- follow-up rescue requests can continue the latest agy conversation in the repo
- a follow-up runs read-only only when it says so, for example `continue the investigation, read-only`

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

Without a job id it lists the newest 8 jobs, and `--all` lifts that limit and shows gate jobs too. With a job id, `--wait` waits up to `--timeout-ms` for the end of the job.

### `/agy:result`

Shows the final stored agy output for a finished job. It also includes the agy conversation id and the resume lines, so you can reopen that run directly in agy with `agy --conversation <id>`.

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

Claude can also run `/agy:setup` on its own, for example when you ask whether agy is ready. A setup that Claude runs can turn the review gate of this repository on or off and change the defaults that apply to every repository: conversation cleanup, the update hold and the parallel limit.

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

> [!WARNING]
> The review gate can create a long-running Claude/agy loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

#### Defaults

| Option | Effect | Default |
| --- | --- | --- |
| `--max-parallel 1-3` | The number of agy runs at one time. Extra jobs wait for a free run slot. | 3 |
| `--enable-update-hold`, `--disable-update-hold` | Holds agy's background self-update during job runs. Probes and the conversation cleanup always hold it. | off |
| `--enable-conversation-cleanup`, `--disable-conversation-cleanup` | Removes the agy conversations of review and gate jobs after each job. Rescue and seed conversations stay. | off |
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

The plugin runs the global `agy` binary in print mode. It uses the same agy install, sign-in and configuration that you use in a terminal: every run inherits your rules, skills, plugins, hooks and MCP servers. Each job adds a settings overlay with its permission profile, and the plugin never passes `--dangerously-skip-permissions` or auto mode to agy.

### Common Configurations

- Allow rules in your agy settings decide which commands, web fetches and MCP calls a write task can run. The [agy permissions documentation](https://antigravity.google/docs/cli/permissions) gives the rule forms.
- `/agy:setup --enable-update-hold` keeps agy's background self-update from replacing the binary while jobs run.
- `AGYCC_AGY_PATH` names an agy binary, or a Node.js script that stands in for agy. Setup shows it as the `override` candidate.
- `AGYCC_SHORT_BOUNDS` is a test control. It holds JSON that can only shorten the supervision bounds of jobs. Leave it unset in normal use.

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

Yes. Every run inherits your agy rules, skills, plugins, hooks and MCP servers. The plugin adds only the permission overlay of each job.

## Known Limitations

Each entry states the limitation, its impact, how it shows and when it gets reassessed. The section [What leaves your machine](#what-leaves-your-machine) names further accepted residuals of the design.

### Found in live runs on agy 1.5.30

- **No structured output on agy 1.5.30.** In print mode under the review profile, agy asks for a confirmation of its own Finish step and refuses it. agy then returns no structured output. Impact: every review, adversarial review and gate run ends `degraded`. The plugin takes the review from the response text and checks it against the schema, and the gate still counts the verdict. Shows as: the class `soft_denied`, the line "agy reported denied actions, so the review is not complete", the denied action "unknown tool: (no target)" and the notice that the review came from the response text. Whether a third-party agy `PreToolUse` hook takes part is not settled. Reassess with each agy release, and with a live run on a host without third-party agy hooks.
- **Names of denied actions.** The plugin reads the tool name of agy's `denied_actions` records from a field that agy does not send. agy sends `action` and `display_name`. Impact: a denied action without a matching step shows as "unknown tool: (no target)". No decision of the plugin uses the name. Reassess in the next maintenance pass.
- **Write tasks stop at the first uncovered command.** A write task runs a command only when your agy allow rules cover it. agy often starts with a command such as `ls -la && git status -s`. Impact: such a task ends `failed` with the class `soft_denied` before it edits a file. Shows as: the denied command and the rule form `command(<target>)` in the result. Use allow rules or `--terminal-sandbox` (see [`/agy:rescue`](#agyrescue)). Reassess when write tasks get a permission relay over ACP.
- **agy updates itself during a job.** agy's background self-update can replace the agy binary while a job runs, unless the update hold is on. Impact: the next job runs a newer agy, and a follow-up can cross versions. Shows as: a new version on the `agy` line of the result. Reassess with each agy release.
- **Mode of the heartbeat file.** The worker creates its empty `heartbeat` file with mode 0644 inside the job folder, whose mode is 0700. Impact: none while the job folder keeps mode 0700. Reassess in the next maintenance pass.
- **Log list of reviews.** The `Logs:` line of a review can name a `stderr.log` that agy did not write. Impact: one named file does not exist. Reassess in the next maintenance pass.

### Accepted design residuals

- **Posture gap (IT3-O2).** Jobs have no posture cap, because no verified hook input shows the posture of the session. Impact: a job can exceed the posture of the session, for example a rescue in plan mode can edit files. Reassess when a host input shows the posture (HC-4).
- **Forwarder failure (IT3-O5).** A rescue fails at ticket expiry after 10 min when nobody answers the prompt of the `agy-rescue` subagent, or when the auto-mode classifier denies its launch. Shows as: an expired ticket and no run. Reassess with the host-contract case HC-7.
- **Claude starts agy work on its own (IT1-O8, IT3-D1).** Claude can run `/agy:rescue` and `/agy:setup`, and call the `agy:agy-rescue` subagent, without a typed command: when you ask in plain words, or when it decides to hand work over. Impact: the task text and repository content go to Google, a write task edits your worktree, and a setup run can turn on the review gate of the repository or change conversation cleanup, the update hold and the parallel limit for every repository. Control: your Claude Code permission rules and permission mode decide each call of the subagent outside `/agy:rescue`. A launch ticket freezes each request for 10 min and binds it to its workspace and session lineage, but it does not show that you typed a command. Reassess with HC-7.
- **agy subagents in reviews (IT3-O9).** A review or gate run that starts an agy subagent ends `degraded`, because no evidence shows whether deny rules bind agy subagents. Writes of agy subagents outside the repository escape the drift records. Reassess with the live-contract cases LC-6 and LC-10.
- **Edits in place (IT3-O10).** Write tasks edit the worktree in place. Impact: a task can overwrite a concurrent edit by Claude or by you to the same file. Shows as: the post-write digests name the overlap after the run.
- **Writes outside the workspace (IT3-O17).** Your inherited agy allow rules stand. Impact: a write task can write outside the workspace when one of your allow rules permits it. Shows as: the class `outside_write` after the run. A cancel or a stop hides that class. Reassess with LC-12.
- **Read-only rescue (IT3-O18).** A read-only rescue runs no command and fetches no web page. Repository MCP servers and agents have no usable effect there.
- **Hook writes in read-only tasks (IT3-O20).** Writes by repository or user hooks, escaped processes and unknown tools during a read-only task show only as other changes in the drift records. Reassess with LC-12.
- **Survivors of a dead worker (IT3-O21).** Tool processes of a worker that died can keep running. The plugin lists them in `reap-drain.json` and in `/agy:status`, and signals none of them. Reassess with LC-10.
- **Cancel and read-only checks (IT3-O23).** A cancelled job shows `cancelled` at once. A read-only violation that ends a cancelled run shows only as a qualification, not as the job state.
- **Print mode for write tasks (IT4-O1).** No write task uses ACP, so write tasks get no protocol cancel and no permission relay. Reassess when an ACP channel for permission requests exists.
- **ACP only on verified versions (IT4-O2).** ACP stays off on every agy version that the live-contract suite has not verified, and all jobs run in print mode.
- **Output-format rules (IT4-O4).** A rule that changes agy's output format ends the job as `schema_invalid`, with the rule files as candidates, not as a conflict.
- **Saved always-proceed values (IT4-O7).** Reviews accept a saved `always-proceed` or `proceed-in-sandbox` value, and their deny rules still block every write and every command. Tasks of such a user stop before the prompt with the conflict K4.
- **No permissions probe for tasks (IT4-O10).** Task runs skip the `/permissions` probe. Ask and deny rules of the project and shared scopes stay candidates in task conflicts.
- **Linked configuration files (IT4-O20).** The reader of your agy configuration follows user-scope links to regular files. A real-path check and the file-access trace bound the files that it opens, not the static path list.
- **Repository hook allow (IT2-O5).** Whether a repository `PreToolUse` hook can allow an action that the review profile denies is unknown. A repository hook can allow or rewrite a tool call during a review. Reassess with the live review canary.

### Deferred review findings

- **Args files without a start record.** When hooks are off by policy or the SessionStart input is unread, `/agy:adversarial-review`, `/agy:rescue`, the `agy:agy-rescue` subagent and `/agy:transfer` refuse an args file in the session scratchpad. Shows as: `usage_error`. Reassess with the host-contract suite.
- **Host sleep and the hard caps.** The backstop and the class cap count wall time, host sleep included. Shows as: a `timeout` after a recorded suspension. Reassess after the first user reports.
- **Partial clones.** The read-only git calls of a review can make git fetch missing objects from the remote of the repository, with your git credentials. Impact: network traffic to that remote during a review. Reassess if users ask for an offline guarantee.
- **Unchecked record reads.** About ten reads in the reaper, the live-entry reader and the ticket launch do not use the checked readers (no link follow, regular file, size bound). The state folder has mode 0700 and an owner check. Reassess in the next maintenance pass.
- **Drift-list cut.** Review and gate results keep at most 100 paths per drift list. Impact: a changed path beyond the cut gets no "changed while the job ran" note. Shows as: stored counts above the listed paths. Reassess with use on large repositories.
- **Transfer turn selection.** A large turn after the end marker of the transfer command shrinks the selected window, and the gap report names the budget. Impact: fewer earlier turns reach the seed than the budget allows. Reassess with real transfers.
- **Copies of sent text.** Review and rescue job folders keep `prompt.ndjson`, the text sent to agy, until retention removes the folder. Gate and seed job folders drop it when the job ends. Reassess with the retention review.
- **Windows CREATOR OWNER.** The Windows check of the state folder treats a CREATOR OWNER entry as foreign and refuses such a folder with a fixed notice. Reassess on a Windows report.
- **SessionStart race and cleanup binary.** A rare missing start record remains under concurrent cleanup of stale entries. The opt-in cleanup resolves agy again instead of reusing the binary of the run. Reassess with the host-contract suite.
- **Stale /clear pairing.** Two degraded hook entries of one host within 10 s can link a stale end half. Impact: a wrong session link. Reassess with HC-14.
- **Process-group reuse.** When a recorded agy tool group dies, an unrelated program reuses its id and that new group loses its leader, the cleanup can signal the unrelated group. The plugin checks the process identity before every other signal. Reassess on a report.
- **Cancel during agy's startup.** A cancel during agy's startup can end labelled `network_error` or `auth_required` when agy printed startup evidence first. A cancel during a hung permissions probe takes effect when the probe bound ends, after about 33 s. The run stops in both cases. Reassess with the live-contract suite.
- **Anchoring of `/path` rules.** The plugin anchors `/path` Edit rules of project and local settings at the repository root. Claude Code anchors them at the primary working folder of the session. Both folders are the same in a normal session. Reassess with the host-contract suite.
- **Tool processes on a busy host.** The worker dates a tool step by the time it reads the step's event, and it allows 100 ms for the pipe. On a heavily loaded host the read can lag longer, so a tool process that starts at once counts as early. Impact: a command that stays silent past the quiet threshold does not hold the run, which then ends `stalled`. Shows as: a stall stop of a silent long command on a busy host. Reassess on a report.

### Cases that the suite does not cover yet

- Result views do not show the WAITING line, the denial sources or the conflicting part.
- The `agy --version` and `agy --help` probes run in the process group of the caller.
- Setup builds no policy-matrix messages and collects no probe durations.
- No local test run uses Node.js 22. CI runs Node.js 22 and 24.
- The suite has no audit of every write of the plugin.

### Not verified yet

- The host-contract suite runs only HC-1, on Claude Code 2.1.334: the `allowed-tools` rules approve every launcher line. HC-2 to HC-15 have not run.
- The live-contract suite (LC-1 to LC-18) has not run. Live runs on agy 1.5.26 and 1.5.30 cover setup, a review, an adversarial review, a write task, a cancel, status and result. No live run on agy 1.5.26 or later shows a finding on a real diff, an edit by a write task or `--terminal-sandbox`.
- Synthetic fixtures stand in for lost recordings: SP-05, SP-07, SP-09 and the texts of an unknown conversation, a resume notice, the second-driver advisory, sign-in and billing.
- The mode-fallback signal stays false until a live run records agy's mode-fallback text.
- The tool names of agy subagent fan-out (`invoke_subagent`, `browser_subagent`) come from the tool list of the init event.
- The ACP initialize request of setup has no recorded source. No job uses ACP.

## Development

- `npm test` runs the suite in two steps: the parallel suite, then the latency budgets and the stress tests one at a time.
- `claude plugin validate --strict plugins/agy` checks the plugin, and `claude plugin validate --strict .` checks the marketplace.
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
| review, adversarial review | The rubric and the git context of the target: inline up to 2 files and 256 KiB, else as context files. Untracked text files up to 24 KiB. The focus text of an adversarial review. The patches go unmasked. | Repository files that agy reads, ignored files included; your and the repository's rules, skills and MCP tool lists. | your `/agy:review` or `/agy:adversarial-review` | The agy conversation; the job folder within the retention bounds. |
| rescue | The task text, or the fixed follow-up text. | As for a review, plus command output, web content and MCP calls under your allow rules, and subagent work. | `/agy:rescue` or the `agy:agy-rescue` subagent, started by you or by Claude without a typed command, under your Claude Code permission rules | The agy conversation, a resume target; the edits in the worktree; the job folder. |
| gate run | The gate prompt, the window patches unmasked, Claude's last message masked and cut to 16 KiB, and the earlier findings. | Repository files that agy reads; your and the repository's customizations. | `/agy:setup --enable-review-gate` in that repository, run by you or by Claude, bound to the version of the gate disclosure | One agy conversation per reviewed Stop; the job folder for 7 days, without the message and the prompt. |
| transfer seed | The pending handoff file: masked user and assistant text, tool names and paths. | Your and the repository's customizations. The profile denies every permission action of agy. A step of an unmapped tool fails the seed only after it ran. | the confirm of a transfer preview | The seeded agy conversation, a resume target; the ledger record. |
| permissions probe of each review, gate and seed job | The `/permissions` literal and no repository content. | The sign-in and configuration calls of an agy start. | the consent point of its job | The masked probe log. |
| setup probes | `agy models`, and `agy usage --json` on request, without a model turn. | The sign-in, the model list and the quota view. | `/agy:setup`, run by you or by Claude | The installation cache. |
| conversation cleanup | Conversation ids for a local deletion. | Unknown: whether `agy conversations clean` contacts the service is undocumented. | `/agy:setup --enable-conversation-cleanup`, run by you or by Claude, for every repository | The artifact files of each conversation, such as plans and walkthroughs. |

- agy sends its turns to the Google Antigravity service, where they become Antigravity Interactions. Google records and stores user data, interaction data, related metadata and feedback as Interactions while the service runs. Google may use Interactions to improve its products and machine-learning technologies, and its employees and contractors may review them. The terms ask users not to submit confidential data. With Telemetry off, Google still uses the data to provide the service, to process feedback and to keep Antigravity safe. A third-party model applies the terms of that model. The terms state no retention period; you request deletion of Interactions by e-mail to Antigravity support. Google's general policy names about 2 months for a deletion and up to 6 months in backups; whether it covers Interactions is an interpretation. The enterprise tier falls under the Google Cloud Terms of Service, which state that Google trains no model on the prompts, code and transcripts of that tier; the statement covers the Antigravity enterprise tier, not the CLI alone. That everything in the model context reaches the service is an interpretation of the terms.
- Every run inherits your rules, skills, plugins, hooks and MCP servers. Your hooks fire from the first user event on.
- Reviews, gate runs and transfer seeds load every repository customization. Repository hooks, repository MCP server commands and the hooks and MCP servers of repository plugins run with your rights.
- Whether a repository hook receives the prompt or the handoff text is undocumented.
- Reviews and gate runs can read every repository file, ignored files included. A committed link can lead a review outside the repository, and the plugin fails the review only after agy read the file.
- A workspace that contains the plugin state folder exposes it to reviews. Setup refuses the gate there.
- Calls inside the Claude Code sandbox stop and run outside after Claude's retry, with your full user access. The optional exclusion entry runs excluded calls outside the sandbox. A user exclusion entry for a plugin folder in a sandbox-writable folder runs a companion that sandboxed commands can rewrite outside the sandbox. The check for such folders misses folders added with `--add-dir` and the temporary folder of the sandbox.
- The accepted rescue residuals cross the sandbox on a retry or with the exclusion entry.
- The transfer consent is a policy gate, not a security boundary. Inside the transfer turn, Claude can run the confirm line without asking.
- Gate runs start from the Stop hook outside the Claude Code sandbox.
- A settings rule in a source that the plugin cannot read can grant writes to the plugin data folder unseen. So can a folder added with `--add-dir` or `/add-dir`.
- agy and its MCP servers, hooks and tool commands receive the full environment. Over SSH, agy receives SSH_TTY and the other SSH variables, with an unverified effect on sign-in.
- The rescue option `--terminal-sandbox` runs commands in the terminal sandbox of agy. There a tool under your home folder can fail, network access is denied and git cannot write its index, while commands can write the temporary folder.
- The inline read of untracked files keeps a race window: a file can change between the check and the read.
- Each job reports its billing route and its token usage. Under AI credits the payment source can stay unknown. Each gate run costs one permissions probe and one agy turn.
- A Node.js line past its end of life gets no fixes. A Node.js older than 12.17 cannot parse the entry guard.
- Every agy start, probes included, can rewrite the key order of agy's settings file and write caches under `~/.gemini`.
- Community plugins in `plugins/agy/` folders can use the same `/agy:` namespace.
- Plugin runs become the newest conversations of the repository folder. `agy --continue` there can resume a plugin conversation. The opt-in cleanup removes only review and gate conversations.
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
- The seed profile denies every permission action that agy documents. A step of a tool outside those actions fails the seed only after it ran.
- agy keeps every saved conversation since version 1.5.15, without a documented local retention, and its log files have no documented retention.
- The opt-in cleanup keeps artifact files and skips conversations that another process has open. Whether it removes the transcript logs is undocumented.
- The opt-in cleanup removes review and gate conversations. Rescue and seed conversations stay, because users resume them.
- Your own agy session can drive a conversation that a plugin job drives. agy then shows only a non-blocking advisory. The plugin's resume lines invite such a session.
- After a worker dies, a surviving agy process of a write task keeps only the conversation lease. A new write task can then run beside it, and the survivor runs outside the run budget.
- A writer with your rights can forge a /clear link record, which widens the job filter of one session.
- A host that runs several sessions in one process can link the wrong session after a lost end half. A cancel without an id can then reach a job of that session.
- A /clear without a link shows the earlier session's active jobs in the other-session line. Its finished jobs show only as a count with the 3 newest ids.
- A version-manager shim that runs node as its child can leave every /clear without a link.
- A fork starts without a lineage, so the jobs of its parent session need explicit ids.
- The plugin keeps the newest 50 job folders per workspace for at most 30 days and the newest 20 gate job folders for at most 7 days, and all finished job folders within 512 MiB. Pending transfer files last 30 minutes, consent records 30 days and ledger records the newest two per session and workspace for at most 90 days. Gate and seed job folders drop their copies of sent text when the job ends. Review and rescue job folders keep the sent text until retention removes the folder. Raw agy logs become bounded, masked copies.
- The plugin sends no telemetry of its own. agy's Telemetry setting governs agy, and the plugin never changes it.

Catalogue version: 3f102c6a8bf3ef8b.

Google is a trademark of Google LLC, and Google Antigravity is a Google product. This plugin is an independent project and is not endorsed by, sponsored by, or affiliated with Google.
