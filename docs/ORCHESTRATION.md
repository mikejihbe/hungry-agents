# Orchestration (spawn + IPC)

Quota-routed **parent and child agent sessions** coordinate through a shared SQLite store, CLI, hooks, and MCP. Every row is scoped by `root_lease_id` so you can see all workstreams in one place.

## Architecture

```text
┌──────────────────────────────────────────────┐
│  hooks_only (default)                         │
│  agents.sqlite · mailbox CLI · hook drain     │
│  · MCP · spawn registry · status heuristics   │
└──────────────────────────────────────────────┘
                      │
          optional TerminalBackend plugins
                      ▼
   rex │ cmux │ orca │ internal (stacked PR) …
```

Terminal plugins are documented in [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md).

## How sessions talk

| Mechanism | Role |
|-----------|------|
| **Messages** | Typed mail between leases (`context`, `nudge`, `status`, `result`, …) in `agents.sqlite` |
| **Hooks** | Unread mail becomes `[hungry-agents overseer]` context on the next hook event |
| **Spawn** | New shimmed CLI process on a routed account (`spawn` / MCP `spawn_child`) |
| **Leases** | JSON lease records under state dir (account, tier, parent link, heartbeat) |

Routing always happens at **new process launch**. In-process host subagents stay on the parent lease.

## Continuation and another account

`agents.sqlite` holds **coordination data** (messages, acks, spawn metadata). It does **not** store full CLI transcripts or replayable session state.

To move work to another account or harness:

1. **Same logical task, new process** — `hungry-agents dispatch` / `resume <lease-id>` with per-lease **handoff** markdown (`checkpoint_handoff` MCP, `$HUNGRY_AGENTS_HANDOFF_FILE`), plus git state.
2. **Delegated sub-work** — `spawn` / `spawn_child` with a prompt and `mailbox send` for context; child posts `status` / `result` upward.
3. **Operator view** — `mailbox status --all` across every `root_lease_id` in `agents.sqlite`.

There is no built-in “read entire session and hot-swap account in place” today; that would require harness-specific transcript capture (out of scope for this layer).

## Storage

`{stateDir}/orchestration/agents.sqlite`

Tables: `messages`, `acks`, `spawns`. Indexes on `to_lease_id` and `root_lease_id`. WAL mode; `mailbox vacuum` prunes aged rows and can compact the file.

Per-root supervisor artifacts (pid file, tail logs) live under `{stateDir}/orchestration/{root_lease_id}/`.

**Env:** `HUNGRY_AGENTS_ROOT_LEASE_ID`, `HUNGRY_AGENTS_PARENT_LEASE_ID`, `HUNGRY_AGENTS_AGENTS_DB`.

## CLI

```bash
hungry-agents spawn --tier medium --prompt "…" [--detach]
hungry-agents mailbox send --to <child> --body "…" [--kind context|nudge]
hungry-agents mailbox post --body "…" [--kind status|result] [--outcome …]
hungry-agents mailbox status [--root <lease>] [--all] [--json]
hungry-agents mailbox tail --child <lease>
hungry-agents mailbox vacuum [--root <lease>] [--no-compact]
hungry-agents mailbox backends [--json]
```

**MCP:** `spawn_child`, `post_to_parent`, `send_to_child`, `children_status`.

## Status heuristics

`mailbox status` reports per-child `suspicion` (`heartbeat_stale`, `zombie`, `idle_maybe_stuck`, `ipc_stale`, …), unread counts, and optional tail availability. These guide nudges and human attention; they do not auto-kill processes.
