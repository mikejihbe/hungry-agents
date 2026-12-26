// CLI help text and shared parse/format helpers.
import { execFileSync } from "node:child_process";
export const HELP_TEXT = `hungry-agents v0.4.0 — Quota-paced multi-account agent scheduler & CLI shim

Usage:
  hungry-agents <command> [options]

Account Onboarding & Lifecycle (Zero Manual Config Editing):
  login <cli> [name] [--no-overage | --allow-overage | --max-overage <usd>]
                     [--tags work,personal] [--hard-limit <pct>]
                     [--url <http-url>] [--api-key <key>] [--model <id>] [--concurrency <n>] [--register-only]
        Sign in to an isolated profile (<cli> = claude|grok|agy|cursor|opencode), auto-discover
        its quota windows & extra_usage status, and save it to config.toml.
        (opencode auto-detects your local opencode.json endpoint; a named cursor
        login signs into an isolated per-account credential store, while an
        unnamed cursor login shares the machine-wide cursor-agent sign-in.)
  logout <account> [--purge] [--dry-run] Remove an account from config (and delete auth dir with --purge)
  install [--no-modify-path] [--daemon] [--clis a,b]
                                         Install PATH shims, hooks, skill, and optional poller
  uninstall [--purge-state] [--purge-profiles] [--dry-run]
                                         Cleanly remove shims, RC PATH block, and hooks

CLI Policy & Window Configuration:
  config [show] [--json]                 Print effective defaults, accounts, and XDG paths
  config set <key> <value>               Set global policy (warn-at, fuse-at, abort-at, grace-calls,
                                         default-tier, probe-interval, max-staleness, cache-ttl,
                                         cache-bonus, auto-discover-windows, allow-no-verify,
                                         untagged-project-policy, tagged-projects-require-tagged-accounts)
  account set <account> [--enable|--disable] [--no-overage|--allow-overage] [--tags work,personal]
                        [--max-overage <usd>] [--hard-limit <pct>] [--target <pct>] [--burst <pct>]
                        [--concurrency <n>] [--url <http-url>]
  project tags show [--json]             Show scheduling tags for cwd git repo (origin + sources)
  project tags set <tags>                Write committed .hungry-agents.toml in repo root
  project origin list [--json]           List global [[projects]] origin tag rules
  project origin set <origin> --tags <t> Upsert global project tags by normalized git origin
  project origin rm <origin>             Remove a global project origin rule
  account window <account> <win-id> [--duration <5h|7d|...>] [--pacing none|corridor]
                                    [--target <pct>] [--hard-limit <pct>] [--burst <pct>]
                                    [--kind rolling|calendar] [--anchor <iso>] [--rm]
  account model <account> --tier <max|high|medium|low> [--model <id>] [--effort <lvl>]
                          [--role primary|overflow] [--turn-cost <pct>] [--windows a,b] [--rm]

MCP Servers (shared by every harness):
  mcp add <name> (--url <url> | -- <command...>) | mcp list | mcp status | mcp login <name> | mcp remove <name>

Telemetry, Scheduling & Debugging:
  status | list [--json] [--cached] [--color|--no-color]
                                         Live probe by default (--cached: stored meters only); utilization & leases
  probe [<account>] [--force] [--debug] [--json]
                                         Poll live quotas (auto-discovers new windows)
  set-quota <account> <win-id> <pct> [--resets-in <5h|7d|...>]
                                         Manually record a quota reading (0..100%)
  explain [--tier <t>] [--cli <c>] [--json]
                                         Explain EDF scores, cache bonus, and disqualifications
  pick [--tier <t>] [--cli <c>] [--json] Output top healthy account as JSON
  open [--tier <t>] [--cli <c>] [-- <args...>]
                                         Pick the top healthy account and open its CLI agent
  dispatch [--tier <t>] [--cli <c>] [--prompt <text>] [--spec-file <path>] [--resume-lease <id>]
                                         (no prompt: open an interactive session on the best account)
                                         Dispatch work with automatic cross-account rollover
  spawn [--tier <t>] [--cli <c>] [--prompt <text>] [--spec-file <path>] [--parent-lease <id>]
        [--terminal-backend hooks_only|internal|rex] [--detach] [--json]
                                         Quota-routed child session under parent lease (orchestration)
  supervise --root-lease <id>              Long-lived supervisor for a root lease (internal backend)
  handoff --summary <md> [--move]        Hand this session off to another account
  handoffs [--all] [--json]              List unclaimed per-lease rollover handoffs
  resume [<lease-id>] [--tier <t>] [--cli <c>]
                                         Resume an unclaimed per-lease handoff
  resume-session <session-id> [--tier <t>] [--cli <c>] [--parent-lease <id>] [--dry-run]
                                         Find a harness session id across logged-in
                                         accounts (incl. agy ~/.gemini/antigravity-cli),
                                         import its transcript, and open a quota-routed
                                         interactive session (optional child of a parent lease)
  agents send --to <lease> --body <text> [--kind nudge|context|...] [--json]
  agents post --body <text> [--kind status|result] [--outcome succeeded|failed|abandoned] [--json]
  agents status [--root <lease-id>] [--all] [--json]  Child health (or global view with --all)
  agents tail --child <lease-id> [--lines N]   Fallback ring log when a backend provides one
  agents backends [--json]                   List terminal backends (add-ons optional)
  agents close --child <lease-id> [--force]     Stop an accepted child and close its window
  agents vacuum [--root <lease-id>] [--older-than-days 90] [--no-compact]
  which <cli> [--tier <t>] [--json]      Show [shim] -> [account + env + args] -> [real binary]
  smoke [--json] [--harness <c>] [--backend <ids>|all] [--live] [--live-spawn] [--strict]
                                         All-harness + terminal-backend smoke (offline by default)
  doctor [--json] [--smoke] [--live] …   Health checks; --smoke runs full harness smoke suite
  daemon [--once]                        Run periodic background probe loop

Run "hungry-agents <command> --help" for its options and examples.
`;

export function formatHours(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "?";
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${hours.toFixed(1)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

export function pct(val: number): string {
  return `${(val * 100).toFixed(1)}%`;
}

export function parseBoolValue(val: string, key: string): boolean {
  const lower = val.trim().toLowerCase();
  if (["true", "1", "on", "yes"].includes(lower)) return true;
  if (["false", "0", "off", "no"].includes(lower)) return false;
  throw new Error(`Invalid boolean "${val}" for ${key} (use on/off or true/false)`);
}

export function isCursorAgentAuthenticated(
  realBin: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const out = execFileSync(realBin, ["status", "--format", "json"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    });
    const parsed = JSON.parse(out) as { isAuthenticated?: boolean };
    return parsed.isAuthenticated === true;
  } catch {
    return false;
  }
}

export function parseMaxOverageUsd(val: unknown): number {
  const usd = Number(String(val).trim().replace(/^\$/, ""));
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error(`--max-overage must be a non-negative dollar amount`);
  }
  return usd;
}
