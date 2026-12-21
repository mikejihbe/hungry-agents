---
name: quota-dispatch
description: >-
  Pick capability tier and account for a new agent CLI session (max/high/medium/low
  across claude, grok, agy, cursor, opencode). Use when choosing tier or account
  before dispatch/spawn, or when explaining scheduler routing — not for subtask
  delegation (use the orchestration skill).
---

# Quota-paced routing (`hungry-agents`)

`hungry-agents` enforces session/weekly pace corridors, fuse handoffs, and tier routing across registered accounts.

## Capability tiers

| Tier | When to Use | Default Routing |
| :--- | :--- | :--- |
| `max` | Problem definition, thorny architecture, root-cause synthesis | Cloud apex (Fable / Grok 4.7 high / agy max / Cursor Grok xhigh) |
| `high` | Spec writing, PR reviews, subtle multi-file refactors | Cloud high |
| `medium` | Standard feature implementation and bug fixes | Sonnet / Composer with local overflow |
| `low` | Repo mapping, test triage, docs, lint cleanup | Local OpenCode primary |

Cursor usage is polled from the dashboard token `cursor-agent` already holds. Override tiers with `hungry-agents account model` when using named non-first-party models.

## Start a routed session

```bash
hungry-agents pick --tier medium --json
hungry-agents dispatch --tier medium --prompt "Implement feature X and run tests"
```

**Subtasks and parallel workers:** use the **orchestration** skill (`spawn` / `agents`), not in-process subagents.

## Fuse and drain inside a session

Managed sessions receive wrap-up / drain context from **hooks** and the `budget_status` / `checkpoint_handoff` MCP tools when limits approach. No separate skill text is required for quota warnings — respond when the hook or MCP tells you to hand off.