# Orchestration (spawn + IPC)

Quota-routed **parent and child agent sessions** coordinate through a shared SQLite store, CLI, hooks, and MCP. Every row is scoped by `root_lease_id` so you can see all workstreams in one place.

## Architecture

```text
┌──────────────────────────────────────────────┐
│  hooks_only (default)                         │
│  agents.sqlite · agents CLI · hook drain        │
│  · MCP · spawn registry · status heuristics   │
└──────────────────────────────────────────────┘
                      │
          optional TerminalBackend plugins
                      ▼
   internal │ rex │ cmux │ orca …
```

Terminal plugins are documented in [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md).

## How sessions talk

| Mechanism | Role |
|-----------|------|
| **Messages** | Typed mail between leases (`context`, `nudge`, `status`, `result`, …) in `agents.sqlite` |
| **Hooks** | Unread mail becomes `[hungry-agents overseer]` context on the next hook event. A `result` or `question` also wakes an idle parent (see Waking an idle parent) |
| **Spawn** | New CLI process on a routed account (`spawn` / MCP `spawn_child`) |
| **Leases** | JSON lease records under state dir (account, tier, parent link, heartbeat) |

Routing always happens at **new process launch**. In-process host subagents stay on the parent lease.

## Continuation and another account

`agents.sqlite` stores **coordination data**: messages, acks, and spawn metadata keyed by `root_lease_id`.

| Goal | Mechanism |
|------|-----------|
| Same task, new routed process | `dispatch`, or `resume <lease-id>` (same lease, same place in the tree) + per-lease handoff (`checkpoint_handoff` MCP, `$HUNGRY_AGENTS_HANDOFF_FILE`) and git state |
| Delegated sub-work | `spawn` / `spawn_child`, `agents send` for context, child `agents post` for `status` / `result` |
| Cross-workstream visibility | `agents status --all` |

## Storage

`{stateDir}/orchestration/agents.sqlite`

Tables: `messages`, `acks`, `spawns`. Indexes on `to_lease_id` and `root_lease_id`. WAL mode; `agents vacuum` prunes aged rows and can compact the file.

Per-root supervisor artifacts (pid file, tail logs) live under `{stateDir}/orchestration/{root_lease_id}/`.

**Env:** `HUNGRY_AGENTS_ROOT_LEASE_ID`, `HUNGRY_AGENTS_PARENT_LEASE_ID`, `HUNGRY_AGENTS_AGENTS_DB`.

## CLI

```bash
hungry-agents spawn --tier medium --prompt "…" [--detach] [--terminal-backend hooks_only|internal]
hungry-agents supervise --root-lease <root>   # internal PTY backend
hungry-agents agents send --to <child> --body "…" [--kind context|nudge]
hungry-agents agents post --body "…" [--kind status|result] [--outcome …]
hungry-agents agents status [--root <lease>] [--all] [--json]
hungry-agents agents tail --child <lease>
hungry-agents agents close --child <lease> [--force]   # after accepting the result
hungry-agents resume-session <session-id> [--parent-lease <lease>]   # rejoins its old parent
hungry-agents agents vacuum [--root <lease>] [--no-compact]
hungry-agents agents backends [--json]
```

`internal` spawn requires `--detach`; supervisor injects `kind: nudge` into the child PTY when that backend is active.

**MCP:** `spawn_child`, `post_to_parent`, `send_to_child`, `close_child`, `children_status`.

## Status heuristics

`agents status` reports per-child `suspicion` (`heartbeat_stale`, `zombie`, `idle_maybe_stuck`, `ipc_stale`, …), unread counts, and optional tail availability. These guide nudges and human attention; they do not auto-kill processes.

## Waking an idle parent

No terminal backend is involved.

| Parent | How it is woken | If the parent forgets |
| --- | --- | --- |
| Claude Code | An `asyncRewake` hook waits while children run | Not needed: the hook is automatic |
| AGY, Grok | The parent runs `hungry-agents agents wait` in the background; the harness wakes it when the command exits | The Stop hook continues the turn once and tells it to |
| Codex | The Stop hook waits while children run, then continues the turn with the report | Not needed: the hook is automatic |
| OpenCode | The plugin waits from the idle hook and hands the report to the session; `opencode run` is held open until it arrives | Not needed: the plugin is automatic |

The spawn result (`next_step`) and the session preamble carry the command.

A session about to move to another account takes no mail. It gets the mail once
it is running there.

Managed OpenCode sessions start with `--standalone`. OpenCode's shared
background server has the environment of whoever started it, so the plugin
stays inactive there.
Hook changes reach a machine through `hungry-agents install`.
