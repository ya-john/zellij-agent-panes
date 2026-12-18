# zellij-agent-panes

A Claude Code plugin that opens a [zellij](https://zellij.dev) pane for every subagent, showing what it is doing live, and closes the pane when the subagent finishes. It is the zellij counterpart of oh-my-opencode-slim's tmux pane integration, for Claude Code.

## What you see

When Claude starts a subagent through the Agent tool, a pane opens beside Claude's own pane, in the same tab:

The pane is titled `cc:<agent id> <type>: <description>`. Below is a capture from a test run, with paths shortened. The `!` line was added by hand to show how a failed or denied call looks; it is drawn in red:

```
== Explore: Read a.txt contents
   agent aca4b5d90992b6dae  started 02:02:55
> task: Read the file C:\work\a.txt and report its answer or contents concisely.

> 02:02:56 Read  C:\work\a.txt
! 02:02:57 Bash  ls missing-dir

The file C:\work\a.txt exists. Its contents are a single line, "alpha".

== completed 02:02:58

(done, closing in 3 s)
```

When the subagent's run ends, whether it completed, failed or was stopped, the viewer prints the outcome, waits a few seconds and exits. zellij then removes the pane (`--close-on-exit`). The plugin also runs `close-pane` as a fallback, and closes any pane it still tracks when the Claude session ends.

## Requirements

- zellij **0.44.1 or later** (tested on 0.46.1, Windows 11). The plugin uses `new-pane --tab-id` and the `tab_id` field of `list-panes --json`.
- Claude Code must itself run **inside zellij**. The plugin reads `ZELLIJ_SESSION_NAME` and `ZELLIJ_PANE_ID`, and does nothing when they are unset.
- Windows: `pwsh` (PowerShell 7) on PATH. macOS and Linux: `sh`.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install zellij-agent-panes --marketplace ya-john/zellij-agent-panes
```

Answer `y` to add the marketplace, then choose a scope (user scope loads it in every session).

From a shell:

```
claude plugin install zellij-agent-panes --marketplace ya-john/zellij-agent-panes
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `ya-john/zellij-agent-panes`, then Add plugin.

You can also use the release zip without a marketplace. Unzip it, then either:
- load it for one session: `claude --plugin-dir <unzipped folder>`
- load it in every session: copy the folder to `~/.claude/skills/zellij-agent-panes`.

## Settings (environment variables)

| Variable | Default | Effect |
| --- | --- | --- |
| `CLAUDE_ZELLIJ_PANES` | on | `off` disables the plugin |
| `CLAUDE_ZELLIJ_PANES_LINGER` | `3` | seconds a finished pane stays visible |
| `CLAUDE_ZELLIJ_PANES_MAX` | `6` | most panes open at once; further subagents get no pane |
| `CLAUDE_ZELLIJ_PANES_BIN` | `zellij` | path to the zellij executable |

## How it works

- `agent.spawn`: after the engine starts the subagent, the plugin finds Claude's tab (`list-panes --json --tab --all`) and creates a pane running `viewer/viewer.ps1` (or `viewer.sh`) on that agent's log. The first pane splits to the right and later ones split down. If zellij can't place a directed split, it retries without a direction. A spawn is never delayed or refused because of zellij.
- `tool.call` and `turn.complete` with that `agentId` add lines to the log, kept under the plugin's data folder.
- `agent.report`: writes the outcome and a done marker. The viewer exits on the marker, and the pane closes.
- `session.end`: closes every pane still tracked.

Only a `terminal_<n>` id printed by `zellij action new-pane` counts as success, because zellij can exit 0 without creating a pane.

## Resumed subagents

When a finished subagent is resumed, for example by `SendMessage`, its pane opens again. The reopened pane starts with the last 30 lines of the earlier run under `-- earlier --`, then shows the new message and the new work. It closes when that run reports.

There are two triggers, so a resume is caught either way:
- `agent.spawn` with `resume` set.
- `turn.start` from an agent this session already gave a pane to, when none of its panes is open. Each run of a subagent is one turn.

A resume in a later session, after `claude --resume`, opens a pane with no earlier lines.

## If Claude crashes

- **Panes:** each viewer checks every 4 s whether the Claude process that opened it is still running. When it isn't, the viewer exits, and zellij closes the pane. A viewer that sees no new output for 2 hours also exits.
- **Logs:** a viewer deletes its own log whenever it exits.
- **Startup sweep:** logs are named `<claude pid>-<agent id>-<time>.log`. At every session start, the plugin deletes logs whose Claude process is no longer running, and any log older than a day. This covers the case where the viewer couldn't clean up, for example because zellij was killed.

## Limits

- Teammates, workflow agents and command forks (spawns with no tool call) get no pane. Claude Code never raises `agent.report` for teammates and workflow agents, so their panes could not be closed.
- Don't run this alongside another plugin that opens zellij panes for subagents. Each subagent would get two panes.

## Tests

`claude plugin test .` runs `hooks/register.test.ts`. It checks:
- The exact zellij argument lists: `new-pane` with `--session`, `--tab-id`, `--name`, `--close-on-exit` and the viewer after `--`, the viewer commands, and `close-pane`.
- The opening lines for a new and a resumed pane.
- The log names the crash sweep relies on.
