# Orchestration (spawn + IPC)

Hungry Agents adds **quota-routed multi-session IPC**: parent and child agents on different leases exchange typed mail without poll loops. Task DAGs stay **out of scope** (Beads, Orca tasks, etc.).

## Core vs optional

```text
┌──────────────────────────────────────────────┐
│  CORE (no Rex, no Orca, no multiplexer)      │
│  SQLite mailbox · hooks drain · mailbox CLI   │
│  · MCP · status heuristics · default hooks_only │
└──────────────────────────────────────────────┘
                      │
          optional TerminalBackend add-ons
                      ▼
   internal │ rex │ cmux │ orca │ …
   (PTY / pane / wake / tail fallback)
```

**You can run and validate the full IPC story with `hooks_only` only** — children started like any normal `claude`/`dispatch` session; parent uses `mailbox send` / `post` and reads replies on the next hook.

See [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md) for the add-on contract. Rex is **deferred** until core behavior is proven.

## Problems this layer solves

| Problem | Why quotas alone are not enough |
|---------|----------------------------------|
| Sub-work on another account | Routing happens at **process launch**; in-process subagents keep the parent lease. |
| Parent needs child progress | Without IPC, the parent re-reads git or waits in silence. |
| Stuck children | Mail on disk does not wake a TUI at a prompt — that needs an **optional** backend nudge. |
| Operator visibility | `mailbox status` aggregates heartbeat, IPC, liveness, optional activity telemetry. |

## Design principles

### SQLite mailbox, not JSONL

Unread queries, concurrent writers, and append-only acks. `node:sqlite` (Node ≥ 22), WAL, 90-day vacuum + SQLite `VACUUM` when rows are deleted (`mailbox vacuum`, pass `--no-compact` to skip reclaim).

### Hooks drain mail — no poll turns

SessionStart / PreToolUse / PostToolUse / Stop: fast no-op if inbox empty; else one `[hungry-agents overseer]` block and `hook_presented` acks.

### Wake is optional

`kind: nudge` may request `pty_then_hook`, but **`hooks_only`** delivers via hook only. Terminal injection is implemented only when a **TerminalBackend** is available (`internal` or an add-on).

### Terminal backends are plugins

Spawn records store `terminal_backend` + opaque `backend_handle_json`. Vendor fields (Rex block ids, Orca dispatch handles, etc.) never leak into core logic.

### Status is heuristic

`suspicion` (`heartbeat_stale`, `zombie`, `idle_maybe_stuck`, …) guides humans and nudges — not automatic kill. Optional `activity_state` comes from a backend when present.

### Tail is fallback only

`mailbox tail` reads a supervisor ring file when `tail_log_path` exists. Otherwise use your terminal UI; add-ons may implement `readTail` later.

## Storage

One shared database for all orchestration workstreams:

`{stateDir}/orchestration/mailbox.sqlite`

Every row is keyed by `root_lease_id` (indexed). Per-root supervisor state (pid file, tails) still lives under `{stateDir}/orchestration/{root_lease_id}/`.

Opening the global DB imports legacy per-root `mailbox.sqlite` files (pre-v3 layout) once.

Env: `HUNGRY_AGENTS_ROOT_LEASE_ID`, `HUNGRY_AGENTS_PARENT_LEASE_ID`, `HUNGRY_AGENTS_MAILBOX_DB` (path to the shared DB).

## CLI

```bash
hungry-agents mailbox send --to <child> --body "…" [--kind context|nudge]
hungry-agents mailbox post --body "…" [--kind status|result] [--outcome …]
hungry-agents mailbox status [--root <lease>] [--all] [--json]
hungry-agents mailbox backends [--json]
hungry-agents mailbox tail --child <lease>   # fallback ring log only
hungry-agents mailbox vacuum [--root <lease>] [--no-compact]
hungry-agents spawn --tier medium --prompt "…" [--detach] [--terminal-backend hooks_only]
```

MCP: `post_to_parent`, `send_to_child`, `children_status`, `spawn_child`.

## Roadmap

| Phase | Scope |
|-------|--------|
| **1–2** | SQLite, CLI, status, hooks, MCP, docs — **hooks_only complete path** |
| **3** | `spawn`, `supervise`, spawn registry, nudge deliver hook + terminal attempt |
| **3b** | Internal PTY wake via supervisor — **stacked PR** on spawn/IPC (#6) |
| **4** | Optional add-on packages (Rex, cmux, Orca, …) via `registerTerminalBackend` |
| **5** | `mailbox wait` for `result` (blocking parent scripts without poll loops) |