---
name: orchestration
description: >-
  REQUIRED for delegating work to other agent sessions. Spawn quota-routed children,
  assign every subtask through spawn/mailbox IPC (not host in-process subagents),
  and balance work across accounts and harnesses. Use for any parallel work, child
  session, parent oversight, progress posts, nudges, or multi-account execution.
---

# Orchestration (default for subtask assignment)

**Rule:** Any work you would assign to a subagent, parallel track, or separate coding session must go through **Hungry Agents orchestration** — `spawn` / `spawn_child` plus mailbox IPC — so routing hits the scheduler and expiring quota gets used.

Do **not** use the host's in-process `Task` / subagent tool when quota routing matters; those stay on the parent's account.

## Parent (coordinator)

1. **Spawn:** `hungry-agents spawn --tier <t> --prompt "…" --detach` or MCP `spawn_child`.
2. **Assign:** `hungry-agents mailbox send --to <child-lease> --body "…" --kind context`.
3. **Monitor:** `hungry-agents mailbox status --json` (use `--all` for every workstream).
4. **Nudge:** `mailbox send --kind nudge` when suspicion says the child is stuck.
5. **Integrate:** Wait for `result` via hooks (no polling loops).

MCP: `spawn_child`, `send_to_child`, `children_status`.

## Child (worker)

1. **Progress:** `mailbox post --kind status --body "…"`.
2. **Done:** `mailbox post --kind result --outcome succeeded|failed --body "summary"`.
3. **Parent mail:** Arrives on hooks as `[hungry-agents overseer]` blocks.

MCP: `post_to_parent`.

## Quota fuse on the same session

Drain / fuse / wrap-up guidance is injected **on hooks** and via `budget_status` MCP when the session is managed. You do not need a separate skill for that mid-turn.

## Continuation on another account

Orchestration mail is not a full session transcript. To resume on another account after fuse or exhaustion: `checkpoint_handoff` + `hungry-agents resume` / `dispatch`, or spawn a new child with handoff text in the prompt.

See `docs/ORCHESTRATION.md` in the hungry-agents repo.