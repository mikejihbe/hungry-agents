---
name: orchestration
description: >-
  Spawn quota-routed child agent sessions and exchange messages with them without
  poll-driven turns. Use when splitting work across accounts or harnesses,
  nudging a stuck child, posting status to a parent, or checking child health
  (suspicion signals). Not for task DAGs—use Beads or similar for dependencies.
---

# Spawn + IPC (Hungry Agents)

Hungry Agents routes **new processes** only. In-process host subagents keep the parent's account.

## Parent workflow

1. Launch a child: `hungry-agents spawn --tier medium --prompt "…"` (parent must have `HUNGRY_AGENTS_LEASE_ID`) or MCP `spawn_child`.
2. Send work: `hungry-agents mailbox send --to <child-lease> --body "…" --kind context`
3. Nudge if stuck: `--kind nudge` (hook delivery always; terminal wake only when a terminal backend add-on is active).
4. Check health: `hungry-agents mailbox status --json` — read `suspicion`, not full logs.
5. **Do not** poll the mailbox in a loop; parent hooks drain child `status` / `result` on the next tool.

MCP (in managed sessions): `spawn_child`, `post_to_parent`, `send_to_child`, `children_status`.

## Child workflow

1. Milestones: `hungry-agents mailbox post --body "…" --kind status`
2. Finish: `mailbox post --kind result --outcome succeeded|failed --body "summary"`
3. Unread parent mail arrives via hooks (`additionalContext`), not by reading SQLite.

## Stuck sessions

Trust `mailbox status` heuristics (`heartbeat_stale`, `idle_maybe_stuck`, `zombie`). Use `mailbox tail --child …` **only** when `tail_available` is true (backend fallback).

Core IPC requires no Rex/Orca. See `docs/ORCHESTRATION.md` and `docs/TERMINAL-BACKENDS.md` in the hungry-agents repo.