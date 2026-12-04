---
name: quota-dispatch
description: >-
  Route and dispatch coding tasks across multiple accounts and agent CLIs
  (Claude Code, Grok Build, Antigravity, and local OpenCode/oMLX) within
  session and weekly quota corridors without hitting paid overages. Use when
  selecting which agent CLI or capability tier (max, high, medium, low) should
  run a task, when spawning Orca workers under quota pacing, or when rolling a
  task over after a quota drain/fuse handoff (.hungry-agents/handoff.md).
---

# Quota-Paced Agent Dispatch (`hungry-agents`)

`hungry-agents` enforces 5-hour and 7-day pace corridors, hard 90% overage ceilings, and 4-tier capability routing (`max`, `high`, `medium`, `low`) across `claude`, `grok`, `agy`, and `opencode`.

## Capability Tiers

Pick the lowest tier that matches the cognitive difficulty of the step:

| Tier | When to Use | Default Routing |
| :--- | :--- | :--- |
| `max` | Problem definition, thorny architecture, root-cause synthesis | Cloud apex (`fable` / `grok-4.7` high / `agy` max) |
| `high` | Spec writing, PR reviews, subtle multi-file refactors | Cloud high (`opus` / `grok-4.7` / `agy` high) |
| `medium` | Standard feature implementation and bug fixes | Cloud medium (`sonnet` / `composer-2.5`) with automatic overflow to local `opencode` |
| `low` | Repo mapping, test triage, docs, lint cleanup, handoff prep | Local `opencode` (`Qwen3.5-122B`) primary, fast cloud overflow |

## Dispatching Work

### 1. Inside Orca (Coordinator Launching Supervised Workers)

Ask `hungry-agents` for the optimal healthy slot before calling `orca orchestration worker-start`:

```bash
hungry-agents pick --tier medium --json
```

Use the returned `chosen.cli` (mapped to Orca's `--agent`: `claude`, `grok`, `antigravity` for `agy`, or `opencode`) — or let `hungry-agents dispatch --orca` invoke `orca orchestration worker-start` directly:

```bash
hungry-agents dispatch --orca --tier medium --task-title "Implement feature X" --spec-file spec.md
```

Because Orca Terminal TUI launches invoke `hungry-agents` PATH shims (`orca account select --account system`), the spawned worker automatically attaches to the leased account profile, hooks, and MCP server.

### 2. Outside Orca (Standalone Shell / Scripts / Rollover Loop)

Run a task with automatic cross-account and cross-harness rollover on exit code `75` (`EX_TEMPFAIL` quota fuse):

```bash
hungry-agents dispatch --tier medium --prompt "Implement feature X and run tests"
```

## Handling Quota Drain Warnings Inside an Active Session

When your session crosses `warn_watermark` (85%), `hungry-agents` injects a drain notice (or you can query the `budget_status` MCP tool anytime):

1. Finish your current atomic file edit; do not start a new sub-task or spawn subagents.
2. Stage/commit or stash cleanly (`git status`, `git add`, `git commit`).
3. Call `checkpoint_handoff` (or write `.hungry-agents/handoff.md`) summarizing the goal, completed edits, test output, and exact next step.
4. Stop your turn cleanly so the next healthy account resumes from `.hungry-agents/handoff.md`.
