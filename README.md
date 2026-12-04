# hungry-agents

Quota-paced multi-account agent scheduler, non-destructive `PATH` shim, and cross-harness wrap-up fuse for **Claude Code (`claude`)**, **Grok Build (`grok`)**, **Antigravity (`agy`)**, and **OpenCode (`opencode` + local `oMLX` / `LM Studio`)**.

Designed to keep multi-subscription setups running near target utilization (e.g., `90%`) across arbitrary rolling or calendar windows (5-hour, 7-day, custom buckets) **without triggering paid overages** or invalidating prompt caches via mid-stream HTTP MITM proxying.

---

## Core Architecture

1. **Configurable N-Window Pace Corridors + EDF (`3C`)**:
   * Every account defines `0..N` quota windows (`5h` burst, `168h` weekly rolling, or fixed `calendar` anchors).
   * Long windows enforce a linear burndown corridor (`target * elapsed_fraction + burst_allowance`) capped strictly at `hard_limit`.
   * Accounts with `overage_capable = true` **fail closed** if quota telemetry is missing or older than `max_probe_staleness_sec`.
   * Eligible accounts are ranked by **Expiring-Headroom Velocity** (`usable_headroom / hours_until_soonest_reset`) with worktree stickiness to keep prompt caches warm.
2. **4-Rung Capability Routing (`max | high | medium | low`)**:
   * `max`: Apex reasoning (`claude-fable` / `grok-4.7` high / `agy` max)
   * `high`: Spec writing, PR reviews, deep debugging (`opus` / `grok-4.7` / `agy` high)
   * `medium`: Standard implementation (`sonnet` / `composer-2.5`) with automatic overflow to local `opencode`
   * `low`: Repo exploration, test triage, docs, lint cleanup — routed to local `opencode` (`oMLX`) first
3. **Three-Stage Drain & Git-Safe Wrap-Up Fuse (`85% -> 90% -> Grace=0`)**:
   * **85% (`DRAINING`)**: Injects a wrap-up notice via harness hooks while leaving tools open.
   * **90% (`WRAPPING_UP`, bounded to `4` grace calls)**: Blocks edits, builds, test loops, and subagents, while **allowing** `git status/diff/log/add/restore/stash/commit` and `.hungry-agents/handoff.md` writes so the agent can leave clean git state.
   * **Grace=0 or 93% (`FUSED`)**: Blocks all tools; if `.hungry-agents/handoff.md` was not written, the outer shim synthesizes a 0-token handoff snapshot from `git status` and `git diff --stat` and exits with code `75` (`EX_TEMPFAIL`) for automatic rollover.
4. **Zero-Mutation Hook Attachment**:
   * Never modifies project worktrees (`.claude/`, `.grok/`, `.agents/`) or your default `~/.claude` / `~/.grok`.
   * Injects hooks per-session from the shim (`claude --plugin-dir`, `agy --settings`, `grok` via `GROK_AUTH_PATH` + isolated `--leader-socket` + Claude-compat config, `opencode` via `OPENCODE_CONFIG_DIR/plugins`).

---

## Installation & Uninstallation

### Requirements
* **Node.js >= 22.5** (uses built-in `node:sqlite` in WAL mode; zero native C++ addons)
* macOS, Linux, or Windows

### Install from Source

```bash
cd ~/code/hungry-agents
npm install
npm run build

# Install shims (~/.local/share/hungry-agents/shims), shell RC PATH block,
# Orca `system` account alignment, and ~/.agents/skills/quota-dispatch:
./dist/cli.mjs install --daemon
```

Options for custom setups (Nix, Home Manager, standalone non-Orca machines):
* `--no-modify-path`: Do not add the `# >>> hungry-agents initialize >>>` block to `~/.zshenv` / `~/.bashrc`; manage `PATH` yourself.
* `--no-orca`: Do not adjust `orca account select --account system`.
* `--clis claude,grok,agy,opencode`: Choose which CLIs receive shims.

### Authenticate Your Account Slots

Edit `~/.config/hungry-agents/config.toml` to match your accounts, then sign into each isolated profile once:

```bash
hungry-agents login claude-work
hungry-agents login claude-personal
hungry-agents login grok-work
hungry-agents login grok-personal

# Fetch initial quota baselines and verify everything passes:
hungry-agents probe
hungry-agents doctor
hungry-agents status
```

### Clean Uninstall

```bash
# Removes PATH shims, shell RC block, poller daemon, and restores Orca account settings
# while preserving ~/.config/hungry-agents/config.toml and OAuth logins in profiles/:
hungry-agents uninstall

# Optional flags if wiping completely:
hungry-agents uninstall --purge-state --purge-profiles
```

---

## Debugging & Introspection Commands

| Command | Purpose |
| :--- | :--- |
| `hungry-agents doctor` | Checks Node runtime, `config.toml`, SQLite WAL health, `PATH` shim shadowing, upstream binaries, and Orca status. |
| `hungry-agents status [--json]` | Displays per-account window effective % (`probed + optimistic_delta`), corridor ceilings, reset timers, and active leases. |
| `hungry-agents explain [--tier high] [--cli claude] [--last]` | Prints EDF scoring math and exact disqualification reasons (or replays `--last` routing decision). |
| `hungry-agents which <cli> [--tier medium]` | Dry-runs `[shim] -> [selected account + env + injected flags] -> [real binary]` without launching a TUI. |
| `hungry-agents probe [<id>] --debug` | Runs live collector probes with redacted payload diagnostics. |
| `hungry-agents config dump` | Prints resolved XDG directories and validated configuration. |
| `hungry-agents set-quota <id> <win> <pct>` | Records a manual utilization snapshot (for testing rollover or manual overrides). |

---

## SQLite Database (`$XDG_STATE_HOME/hungry-agents/state.db`)

`state.db` stores **ephemeral runtime telemetry only** — never OAuth tokens/keys (kept in isolated CLI profile dirs / OS Keychain) and never source-of-truth config (`config.toml`). Deleting `state.db` is always non-destructive.

* `probe_snapshots`: Authoritative quota polls + 14-day burndown history.
* `optimistic_ledger`: Between-poll pessimistic per-turn burn estimates, reconciled automatically when `probed_at_ms` advances.
* `leases`: Active & recent shimmed CLI sessions, PIDs, and fuse state (`ACTIVE` / `DRAINING` / `WRAPPING_UP` / `FUSED` / `EXITED`).
* `handoffs`: Registry of `.hungry-agents/handoff.md` rollover checkpoints per worktree.
* `routing_decisions`: Ring buffer (last 1,000 routing decisions) backing `hungry-agents explain --last`.
* `runtime_meta`: Schema version and background poller heartbeat.
