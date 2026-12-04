---
name: quota-dispatch
description: >-
  Route and dispatch coding tasks across multiple accounts and agent CLIs
  (Claude Code, Grok Build, Antigravity, Cursor, and local OpenCode/oMLX) within
  session and weekly quota corridors without hitting paid overages. Use when
  selecting which agent CLI or capability tier (max, high, medium, low) should
  run a task, when spawning Orca workers under quota pacing, or when rolling a
  task over after a quota drain/fuse handoff.
---

# Quota-Paced Agent Dispatch (`hungry-agents`)

`hungry-agents` enforces configurable session and weekly pace corridors, hard 90% overage ceilings, cache-warmth stickiness, and 4-tier capability routing (`max`, `high`, `medium`, `low`) across `claude`, `grok`, `agy`, `cursor`, and `opencode`.

## Capability Tiers

| Tier | When to Use | Default Routing |
| :--- | :--- | :--- |
| `max` | Problem definition, thorny architecture, root-cause synthesis | Cloud apex (`claude-fable` / `grok-4.7` high / `agy` max / `cursor` grok-4.7-xhigh) |
| `high` | Spec writing, PR reviews, subtle multi-file refactors | Cloud high (`opus` / `grok-4.7` / `agy` high / `cursor` grok-4.7-high) |
| `medium` | Standard feature implementation and bug fixes | Cloud medium (`sonnet` / `composer-2.5`) with automatic overflow to local `opencode` |
| `low` | Repo mapping, test triage, docs, lint cleanup, handoff prep | Local `opencode` (`Qwen3.5-122B`) primary, fast cloud overflow |

Cursor runs Grok 4.7 at max/high and Composer 2.5 at medium/low, all drawn from Cursor's first-party pool; cursor usage is polled live from Cursor's dashboard endpoint using the token `cursor-agent` already holds. If you override a cursor tier to a named non-first-party model, rebind its windows to `billing-cycle,billing-cycle-api`.

## Dispatching Work

### 1. Inside Orca (Coordinator Launching Supervised Workers)

Ask `hungry-agents` for the optimal healthy slot before calling `orca orchestration worker-start`:

```bash
hungry-agents pick --tier medium --json
```

Use the returned `orca_agent_id` (`claude`, `grok`, `antigravity`, `cursor`, or `opencode`), or invoke `hungry-agents dispatch --orca` directly:

```bash
hungry-agents dispatch --orca --tier medium --task-title "Implement feature X" --spec-file spec.md
```

### 2. Outside Orca (Standalone Rollover Loop)

```bash
hungry-agents dispatch --tier medium --prompt "Implement feature X and run tests"
```

## Handling Quota Drain Warnings Inside an Active Session

When your session crosses `warn_watermark` (85%), `hungry-agents` injects a drain notice (or call the `budget_status` MCP tool anytime):

1. Finish your current atomic file edit; do not start new sub-tasks or spawn subagents.
2. Stage/commit or stash cleanly (`git status`, `git add`, `git commit`).
3. Call the `checkpoint_handoff` MCP tool (or write to `$HUNGRY_AGENTS_HANDOFF_FILE`) summarizing the goal, completed edits, test output, and exact next step. Each lease gets its own isolated handoff file (`handoffs/<lease-id>.md`), keeping the git worktree clean and preventing concurrent session collisions.
4. End your turn cleanly so the next healthy account resumes from your lease handoff.
