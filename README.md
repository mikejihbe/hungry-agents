# hungry-agents

Quota-paced multi-account agent scheduler, non-destructive `PATH` shim, and cross-harness wrap-up fuse for **Claude Code (`claude`)**, **Grok Build (`grok`)**, **Antigravity (`agy`)**, and **OpenCode (`opencode` + local `oMLX` / `LM Studio`)**.

Zero manual configuration files, zero SQLite databases — accounts are onboarded and tuned directly via the CLI, and ephemeral runtime state lives in plain, lock-free JSON files (`$XDG_STATE_HOME/hungry-agents/`).

---

## Quick Start

```bash
cd ~/code/hungry-agents
npm install && npm run build

# 1. Install PATH shims, Orca `system` account alignment, skill, and optional poller:
./dist/cli.mjs install --daemon

# 2. Sign in & auto-register your accounts (auto-discovers windows & extra_usage status):
hungry-agents login claude work --no-overage
hungry-agents login claude personal
hungry-agents login grok work --no-overage
hungry-agents login grok personal
hungry-agents login agy
hungry-agents login opencode studio --url http://mac-studio.local:11435 --model omlx/Qwen3.5-122B-A10B-4bit

# 3. Inspect live quotas, corridors, and setup health:
hungry-agents status
hungry-agents doctor
```

---

## How It Works

1. **Auto-Discovered Windows & Staggered Pace Corridors**:
   * `hungry-agents login` probes each provider immediately, auto-discovering active buckets (`5h`, `7d`, `7d-fable`, `7d-opus`, `gemini-5h`, `gemini-weekly`, etc.) and checking whether paid extra usage (`extra_usage.is_enabled`) is active on OAuth accounts.
   * Long windows enforce a linear burndown corridor (`target * elapsed_fraction + burst_allowance`) capped at `hard_limit`.
   * Accounts with `overage_capable = true` **fail closed** if telemetry is missing or stale.
2. **EDF Expiring-Headroom Scoring + Cache-Warmth TTL Stickiness**:
   * Ranks eligible accounts by `usable_headroom / hours_until_soonest_reset` ("drain what expires soonest").
   * Grants a decaying prompt-cache stickiness bonus within the 5-minute provider cache TTL (`cache_ttl_sec = 300`) scaled by estimated cached context tokens (`0..80k+`), dropping to `0` once the cache is cold.
3. **4-Rung Capability Routing (`max | high | medium | low`)**:
   * `max`: Apex reasoning (`claude-fable` / `grok-4.7` high / `agy` max)
   * `high`: Spec writing, PR reviews, deep debugging (`opus` / `grok-4.7` / `agy` high)
   * `medium`: Standard implementation (`sonnet` / `composer-2.5`) with automatic overflow to local `opencode`
   * `low`: Repo exploration, test triage, docs, lint cleanup — routed to local `opencode` (`oMLX`) first
4. **Three-Stage Drain & Per-Lease Rollover Handoffs (`85% -> 90% -> Grace=0`)**:
   * **85% (`DRAINING`)**: Injects a wrap-up notice via harness hooks while leaving tools open.
   * **90% (`WRAPPING_UP`, 4 grace calls)**: Blocks edits, builds, test loops, and subagents, while **allowing** `git status/diff/log/add/restore/stash/commit` and per-lease handoff writes (`checkpoint_handoff` MCP tool or `$HUNGRY_AGENTS_HANDOFF_FILE`).
   * **Collision-Free Per-Lease Handoffs**: Stored at `$XDG_STATE_HOME/hungry-agents/handoffs/<lease-id>.md` so concurrent agents in the same worktree never overwrite each other and `git status` stays completely clean.

---

## CLI Reference

```bash
# Onboarding & removal
hungry-agents login <claude|grok|agy|opencode> [name] [--no-overage] [--hard-limit 90%]
hungry-agents logout <account> [--purge]

# CLI policy & window customization (no TOML editing needed)
hungry-agents config show
hungry-agents config set warn-at 85%
hungry-agents config set fuse-at 90%
hungry-agents account set claude:work --no-overage --hard-limit 90% --burst 15%
hungry-agents account window grok:work 7d --duration 168h --pacing corridor --target 90%
hungry-agents account model claude:work --tier max --model claude-fable --effort high

# Introspection & task dispatch
hungry-agents status [--json]
hungry-agents explain [--tier high] [--cli claude]
hungry-agents which claude --tier high
hungry-agents probe [<account>] [--debug]
hungry-agents dispatch --tier medium --prompt "Implement feature X"
hungry-agents handoffs [--all]
hungry-agents resume [<lease-id>]
hungry-agents doctor

# Clean uninstall (preserves auth profiles unless --purge-profiles is passed)
hungry-agents uninstall
```

---

## Runtime Filesystem Layout (Plain JSON, Zero Database)

* **Declarative Config:** `$XDG_CONFIG_HOME/hungry-agents/config.toml`
* **Isolated CLI Profiles & Shims:** `$XDG_DATA_HOME/hungry-agents/{profiles,shims,plugins}/`
* **Lock-Free Runtime State:** `$XDG_STATE_HOME/hungry-agents/`
  * `quotas/<account>.json` — Latest probed window readings per account (atomic write-rename).
  * `leases/<lease-id>.json` — Per-session PID, fuse state, grace counter, and un-reconciled turn deltas.
  * `handoffs/<lease-id>.md` — Per-lease rollover handoff markdown.
