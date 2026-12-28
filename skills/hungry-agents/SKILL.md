---
name: hungry-agents
description: >-
  Quota-routed child sessions and parent/child IPC when HUNGRY_AGENTS_LEASE_ID is set.
  Use for "spawn a child", "delegate to another account", "hungry-agents", fan-out,
  supervise workers, orchestration under Hungry Agents — NOT Orca worktree workers.
  Replaces the old quota-dispatch skill name; do not confuse with Orca's orchestration skill.
---

# Hungry Agents orchestration

**Trigger:** `HUNGRY_AGENTS_LEASE_ID` is set (a session Hungry Agents started), or the user asks to spawn a **quota-routed child** / use another account.

**Mandatory:** Use Hungry Agents `spawn` / MCP `spawn_child` plus `agents` IPC. **Never** use the host's in-process `Task` / `invoke_subagent` / subagent tools for delegatable work — those stay on the parent lease and ignore quota routing.

**Not Orca:** Orca's `~/.agents/skills/orchestration` is a different skill (worktree workers). This skill is `hungry-agents` under `~/.agents/skills/hungry-agents`.

## Spawn modes (read before turn 1)

| Invocation | Child behavior |
|------------|----------------|
| `spawn --tier <t> --prompt "task…" --detach` | **Headless one-shot:** harness runs with that prompt until exit (Rex block shows plain stdout, not the full agy TUI). Put full instructions in `--prompt`. |
| `spawn --tier <t> --detach` (no `--prompt`) | **Interactive TUI child** in Rex or local terminal. Assign work with `agents send --to <lease> --kind context --body "…"`. |
| MCP `spawn_child` | Same routing as CLI spawn. |

**Child completion:** Workers must run `hungry-agents agents post --kind result --outcome succeeded|failed --body "summary"`. Hooks do **not** auto-inject that instruction; a `result` or `question` wakes an idle parent. Claude Code, Codex and OpenCode parents are woken automatically. AGY and Grok parents must run `hungry-agents agents wait` as a background command after spawning (the spawn result's `next_step` gives the exact command).

**Follow-up after headless spawn:** `agents send --to <child-lease> --kind context|nudge` (no need to re-spawn).

## Parent flow

1. `hungry-agents spawn --tier <t> --prompt "…" --detach` or MCP `spawn_child`.
2. `hungry-agents agents send --to <child-lease> --body "…" --kind context` (interactive children).
3. `hungry-agents agents status --json` (`--all` for every workstream).
4. Once you accept a child's result, close it: `hungry-agents agents close --child <child-lease>` (ends the session and its Rex window). `--force` closes one with no result, or with children still running.
5. MCP: `send_to_child`, `close_child`, `children_status`, `budget_status`.

## agy sandbox (EPERM) — read before spawning

agy’s default **command sandbox** blocks reads under `~/.config` and `~/Library`. Hungry Agents needs both for normal operation:

| Path | Why |
|------|-----|
| `~/.config/hungry-agents/config.toml` | Account config + scheduler |
| `~/Library/.../rex/` (`REX_SERVER` socket, Rex binaries) | `--terminal-backend rex` |

**Symptoms:** `EPERM: operation not permitted, open '…/config.toml'`, `rex` / backend “not available”, or spawn falling back / failing while a manual terminal `rex ls` works.

**Do this:** Run `hungry-agents spawn` (and `probe` / `status` if needed) from an **unsandboxed** shell — e.g. agy’s full shell, your Terminal app, or MCP `spawn_child` when it executes outside the sandbox. Do **not** rely on agy’s sandboxed `run_command` for spawn unless the user widens sandbox policy.

**Narrow escape hatch:** `hungry-agents spawn --terminal-backend hooks_only` avoids Rex sockets but still needs config unless `HUNGRY_AGENTS_CONFIG_DIR` points somewhere the sandbox allows (prefer unsandboxed).

## agy hooks, MCP, and Rex

- SessionStart / hooks inject `[hungry-agents]` lease context when Hungry Agents starts agy; Hooks and MCP servers are installed in `~/.gemini/config` (agy ignores `GEMINI_CONFIG_DIR`); they do nothing outside a hungry-agents lease.
- Inside Rex (`REX_BLOCK` + `REX_SERVER`): default backend is `rex`. If `rex ls` fails (often sandbox), spawn **errors** unless you pass `--terminal-backend hooks_only` explicitly.

```bash
hungry-agents spawn --help   # flags without reading source
```

Harness ids: `claude`, `grok`, `agy`, `cursor`, `opencode`, `codex`. Tiers: `max`, `high`, `medium`, `low`.

Validate setup: `hungry-agents smoke --live --json` (all harnesses; `--live-spawn --validate-spawn` or `--matrix` for full harness×backend matrix with post-spawn checks). See `docs/SMOKE-HARNESSES.md` and `npm run test:smoke:matrix`.

See `docs/ORCHESTRATION.md` in the hungry-agents repo.