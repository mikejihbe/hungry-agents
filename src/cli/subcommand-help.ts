/** Per-subcommand --help text (parseArgs rejects unknown --help unless listed per option). */

export function argvWantsHelp(args: string[]): boolean {
  return args.includes("-h") || args.includes("--help");
}

export const SPAWN_HELP = `hungry-agents spawn — quota-routed child under the current parent lease

Usage:
  hungry-agents spawn [options] [-- <harness args...>]

Requires HUNGRY_AGENTS_LEASE_ID on the parent (or --parent-lease <id>).

Options:
  --tier <max|high|medium|low>     Capability tier (default: config default_tier)
  --cli <claude|grok|agy|cursor|opencode>
  --prompt <text>                Initial prompt (interactive TUI on rex/internal; headless on hooks_only)
  --spec-file <path>             Same as --prompt but read from file
  --parent-lease <lease-id>      Parent lease (default: env HUNGRY_AGENTS_LEASE_ID)
  --terminal-backend <id>        hooks_only | internal | rex (default: hooks_only, or rex inside Rex)
  --detach                       Detach child process (default false; required for rex/internal)
  --interactive                  Force interactive TUI mode even when --prompt is given
  --headless                     Force headless one-shot mode (-p / run) even on rex/internal
  --no-focus                     Open Rex child window without focusing it
  --label <text>                 Custom Rex window/block label
  --json                         Print spawn result JSON
  -h, --help                     Show this help

Modes:
  On rex / internal: opens an interactive TUI agent seeded with --prompt (unless --headless is passed).
  On hooks_only: runs headless when --prompt or --spec-file is given, or interactive TUI without --prompt.

Inside agy: run spawn from an unsandboxed shell when Rex or ~/.config must be reachable.
`;

export const DISPATCH_HELP = `hungry-agents dispatch — route work with automatic quota rollover

Usage:
  hungry-agents dispatch [options] [-- <harness args...>]

Options:
  --tier <max|high|medium|low>
  --cli <harness>
  --prompt <text>                Non-interactive when set
  --spec-file <path>
  --resume-lease <id>            Continue from a prior lease handoff
  --max-rollovers <n>            Most account moves; unlimited by default
  --json
  -h, --help
`;

export const AGENTS_HELP = `hungry-agents agents — orchestration IPC (parent ↔ child)

Usage:
  hungry-agents agents <subcommand> [options]

Subcommands:
  send   --to <lease> --body <text> [--kind context|nudge|...] [--json]
  post   --body <text> [--kind status|result] [--outcome succeeded|failed|abandoned] [--json]
  wait   [--lease <lease>]
         Blocks until a child posts a result or question, prints it, then exits.
         Non-Claude parents run it as a background command so completion wakes them.
  status [--root <lease-id>] [--all] [--done] [--json]
         --all lists every session by title and terminal; --done adds finished ones
         Lease ids may be shortened to any unique prefix.
  tail   --child <lease-id> [--lines N]
  vacuum [--root <lease-id>] [--older-than-days 90]
  backends [--json]

Use "hungry-agents agents <subcommand> --help" for subcommand-specific flags (when implemented).
Global: -h, --help on this list.
`;