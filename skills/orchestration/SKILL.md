---
name: orchestration
description: >-
  REQUIRED default for all subtask assignment. Spawn quota-routed child sessions,
  route parallel work through spawn/agents IPC (never host in-process subagents),
  and balance load across accounts and harnesses. Use whenever you would delegate,
  fan out, supervise children, post progress, nudge, dispatch, pick tier, or run
  work on another account.
---

# Orchestration (subsumes subtask assignment)

**Mandatory:** Treat Hungry Agents orchestration as the **only** way to assign subtasks, parallel tracks, or separate coding sessions when this project runs under `hungry-agents` shims. Use `spawn` / `spawn_child` plus `agents` IPC so the scheduler places work on the right account and tier and consumes quota you would otherwise waste.

**Never** use the host's in-process `Task` / subagent tool for delegatable work — those stay on the parent's lease and ignore quota routing.

## Routing a new session

The scheduler picks account, harness, and tier; you do not pick model names in prose.

```bash
hungry-agents pick --tier medium --json
hungry-agents dispatch --tier medium --prompt "…"
hungry-agents spawn --tier medium --prompt "…" --detach
```

Harness ids: `claude`, `grok`, `agy` (Antigravity / NEON CLI), `cursor`, `opencode`. Tiers: `max`, `high`, `medium`, `low` — the scheduler binds models per account config, not from this skill.

MCP: `recommend_next`, `budget_status`, `spawn_child`.

## Parent (coordinator)

1. **Spawn:** `hungry-agents spawn --tier <t> --prompt "…" --detach` or MCP `spawn_child`.
2. **Assign:** `hungry-agents agents send --to <child-lease> --body "…" --kind context`.
3. **Monitor:** `hungry-agents agents status --json` (`--all` for every workstream).
4. **Nudge:** `agents send --kind nudge` when status suspicion says the child is stuck.
5. **Integrate:** Child `result` arrives on your next hook — no polling loops.

MCP: `send_to_child`, `children_status`.

## Child (worker)

1. **Progress:** `agents post --kind status --body "…"`.
2. **Done:** `agents post --kind result --outcome succeeded|failed --body "summary"`.
3. **Parent mail:** Hooks inject `[hungry-agents overseer]` blocks.

MCP: `post_to_parent`.

## Optional PTY nudge (`internal` backend)

Default is hook-only IPC. When a child TUI needs a terminal wake:

```bash
hungry-agents spawn --tier <t> --prompt "…" --detach --terminal-backend internal
hungry-agents agents send --to <child> --kind nudge --body "…"
```

`spawn` can start the per-root supervisor automatically; long-running roots may also use `hungry-agents supervise --root-lease <root>`.

## Fuse and quota drain

When this session is lease-managed, wrap-up and fuse guidance arrives **just-in-time** from hooks and MCP (`budget_status`, `checkpoint_handoff`). Respond when told to hand off.

## Continuation on another account

Orchestration mail is coordination, not a full transcript. After fuse or exhaustion: write `checkpoint_handoff`, then `hungry-agents resume` / `dispatch`, or spawn a new child with handoff text in the prompt.

See `docs/ORCHESTRATION.md` in the hungry-agents repo.