/**
 * One help page per command and subcommand. `main.ts` prints these before any
 * command runs, so `--help` never has side effects. Every page needs examples;
 * test/cli-help.test.ts fails when a command has no page.
 */
import { MCP_ADD_EXAMPLES } from "../mcp/add-args.js";

interface Page {
  summary: string;
  usage: string[];
  options?: string[];
  notes?: string[];
  examples: string[];
}

const TIER = "--tier <max|high|medium|low>   Capability tier (default: config default_tier)";
const CLI = "--cli <claude|grok|agy|cursor|opencode>";
const JSON_OPT = "--json                          Print JSON";

const PAGES: Record<string, Page> = {
  init: {
    summary: "Write an empty config file",
    usage: ["init [--force]"],
    options: ["--force                         Overwrite an existing config"],
    examples: ["init"],
  },
  install: {
    summary: "Install PATH shims, hooks, the skill and the optional poller",
    usage: ["install [--no-modify-path] [--daemon] [--clis a,b] [--json]"],
    options: [
      "--no-modify-path                Leave shell RC files alone",
      "--daemon                        Also install the background quota poller",
      "--clis <a,b>                    Only shim these harnesses (default: all)",
      JSON_OPT,
    ],
    examples: ["install", "install --clis claude,grok --no-modify-path"],
  },
  uninstall: {
    summary: "Remove shims, the RC PATH block and hooks",
    usage: ["uninstall [--purge-state] [--purge-profiles] [--dry-run] [--json]"],
    options: [
      "--purge-state                   Also delete leases, quota readings and handoffs",
      "--purge-profiles                Also delete every account's sign-in",
      "--dry-run                       List what would be removed; change nothing",
      JSON_OPT,
    ],
    examples: ["uninstall --dry-run", "uninstall --purge-state --purge-profiles --dry-run"],
  },
  logout: {
    summary: "Remove an account from the config (aliases: rm, remove)",
    usage: ["logout <account> [--purge] [--dry-run]"],
    options: [
      "--purge                         Also delete the account's sign-in directory",
      "--dry-run                       Show what would be removed; change nothing",
    ],
    examples: ["logout claude:work --dry-run", "logout grok:personal --purge"],
  },
  login: {
    summary: "Sign in to an isolated profile and register it",
    usage: [
      "login <claude|grok|agy|cursor|opencode> [name] [options]",
      "login <account>                 Sign an existing account in again",
    ],
    options: [
      "--no-overage | --allow-overage  Refuse or allow paid overflow",
      "--max-overage <usd>             Cap paid overflow; 0 means included quota only",
      "--tags <work,personal>          Which projects may use this account",
      "--hard-limit <pct>              Never go past this share of a window",
      "--concurrency <n>               Most sessions at once",
      "--url <http-url>                Endpoint (opencode)",
      "--api-key <key>                 Endpoint key (opencode)",
      "--model <id>                    Default model",
      "--register-only                 Save the account without signing in",
      "--no-install                    Do not install shims on first use",
      JSON_OPT,
    ],
    examples: [
      "login claude work --no-overage --tags work",
      "login claude:work",
      "login opencode studio --url http://mac-studio.local:11435",
    ],
  },
  config: {
    summary: "Show or change global policy",
    usage: ["config [show]", "config set <key> <value>"],
    examples: ["config show", "config set default-tier high"],
  },
  "config show": {
    summary: "Print effective defaults, accounts and paths as JSON",
    usage: ["config show"],
    examples: ["config show"],
  },
  "config set": {
    summary: "Set a global policy value",
    usage: ["config set <key> <value>"],
    options: [
      "Keys: warn-at, fuse-at, abort-at, grace-calls, default-tier, probe-interval,",
      "      max-staleness, cache-ttl, cache-bonus, auto-discover-windows,",
      "      allow-no-verify, untagged-project-policy,",
      "      tagged-projects-require-tagged-accounts, permissions",
      "permissions bypass (default): harnesses run tools without asking.",
      "permissions prompt: each harness keeps its own checks. To set one account,",
      "      add permission_mode = \"prompt\" to its entry in config.toml.",
    ],
    examples: [
      "config set warn-at 80%",
      "config set permissions prompt",
      "config set untagged-project-policy allow_all",
    ],
  },
  account: {
    summary: "Change one account",
    usage: ["account set <account> [options]", "account window <account> <window-id> [options]", "account model <account> --tier <t> [options]"],
    examples: ["account set claude:work --tags work", "account model claude:work --tier high --effort high"],
  },
  "account set": {
    summary: "Enable, tag or limit an account",
    usage: ["account set <account> [options]"],
    options: [
      "--enable | --disable",
      "--no-overage | --allow-overage",
      "--max-overage <usd>             0 means included quota only",
      "--tags <work,personal>",
      "--hard-limit <pct>              Applies to every window",
      "--target <pct>                  Applies to every window",
      "--burst <pct>                   Applies to paced windows",
      "--concurrency <n>",
      "--url <http-url>",
    ],
    examples: ["account set claude:work --tags work --no-overage", "account set grok:personal --disable"],
  },
  "account window": {
    summary: "Add, change or remove a quota window",
    usage: ["account window <account> <window-id> [options]"],
    options: [
      "--duration <5h|7d>",
      "--pacing <none|corridor>",
      "--target <pct>",
      "--hard-limit <pct>",
      "--burst <pct>",
      "--kind <rolling|calendar>",
      "--anchor <iso-time>",
      "--rm                            Remove the window",
    ],
    examples: ["account window claude:work 7d --pacing corridor --target 90%", "account window claude:work 5h --rm"],
  },
  "account model": {
    summary: "Set which model an account uses for a tier",
    usage: ["account model <account> --tier <max|high|medium|low> [options]"],
    options: [
      "--model <id>",
      "--effort <level>",
      "--role <primary|overflow>",
      "--turn-cost <pct>               Estimated share of a window per turn",
      "--windows <a,b>                 Windows this model draws from",
      "--rm                            Remove the tier",
    ],
    examples: ["account model claude:work --tier high --effort high", "account model claude:work --tier low --rm"],
  },
  project: {
    summary: "Decide which account tags a project may use",
    usage: ["project tags <show|set> ...", "project origin <list|set|rm> ..."],
    examples: ["project tags show", "project origin list"],
  },
  "project tags": {
    summary: "Tags for the current git repository",
    usage: ["project tags show [--json]", "project tags set <tags>"],
    examples: ["project tags show", "project tags set work"],
  },
  "project tags show": {
    summary: "Show this repository's tags and where they come from",
    usage: ["project tags show [--json]"],
    options: [JSON_OPT],
    examples: ["project tags show --json"],
  },
  "project tags set": {
    summary: "Write .hungry-agents.toml in the repository root (commit it)",
    usage: ["project tags set <tags>"],
    examples: ["project tags set work", "project tags set work,personal"],
  },
  "project origin": {
    summary: "Tag projects by git origin, without committing a file",
    usage: ["project origin list [--json]", "project origin set <origin> --tags <t>", "project origin rm <origin>"],
    examples: ["project origin list"],
  },
  "project origin list": {
    summary: "List origin tag rules",
    usage: ["project origin list [--json]"],
    options: [JSON_OPT],
    examples: ["project origin list --json"],
  },
  "project origin set": {
    summary: "Add or replace the tags for a git origin",
    usage: ["project origin set <origin> --tags <t>"],
    options: ["--tags <work,personal>          Required"],
    examples: ["project origin set git@github.com:acme/app.git --tags work"],
  },
  "project origin rm": {
    summary: "Remove the tags for a git origin",
    usage: ["project origin rm <origin>"],
    examples: ["project origin rm git@github.com:acme/app.git"],
  },
  mcp: {
    summary: "MCP servers shared by every harness",
    usage: [
      "mcp add <name> (--url <url> | -- <command...>)",
      "mcp list [--json]",
      "mcp status [--json]",
      "mcp login <name>",
      "mcp remove <name>",
    ],
    notes: [
      "Sessions started through hungry-agents on claude, agy, grok and opencode get",
      "these servers. Sessions already running pick them up when restarted. You sign",
      "in to a remote server once; a browser opens for it. You can also just ask an",
      'agent: "add the Linear MCP".',
    ],
    examples: MCP_ADD_EXAMPLES.split("\n").map((l) => l.trim()).filter(Boolean),
  },
  "mcp add": {
    summary: "Share a server with every harness",
    usage: ["mcp add <name> (--url <url> | -- <command...>) [options]"],
    options: [
      "--url <url>                     Remote server",
      "--transport <http|sse>          Default http",
      '--header "Name: value"          Header for a remote server (repeatable)',
      "--env KEY=value                 Environment for a command server (repeatable)",
      "--tags <a,b|none>               Which accounts see it (default: by project tags)",
      "--force                         Replace a server that has the same name",
      "--dry-run                       Show what would change",
    ],
    examples: MCP_ADD_EXAMPLES.split("\n").map((l) => l.trim()).filter(Boolean),
  },
  "mcp list": {
    summary: "List shared servers",
    usage: ["mcp list [--json]"],
    options: [JSON_OPT + " (header and env values are hidden)"],
    examples: ["mcp list"],
  },
  "mcp status": {
    summary: "What each signed-in account actually gets",
    usage: ["mcp status [--json]"],
    options: [JSON_OPT],
    examples: ["mcp status"],
  },
  "mcp login": {
    summary: "Sign in to a remote shared server",
    usage: ["mcp login <name> [--tags <t>]"],
    options: ["--tags <a,b|none>               Which one, when a name is shared twice"],
    examples: ["mcp login linear", "mcp login linear --tags work"],
  },
  "mcp remove": {
    summary: "Stop sharing a server",
    usage: ["mcp remove <name> [--tags <t>] [--dry-run]"],
    options: [
      "--tags <a,b|none>               Which one, when a name is shared twice",
      "--dry-run                       Show what would change",
    ],
    examples: ["mcp remove linear --dry-run"],
  },
  status: {
    summary: "Utilization and leases for every account (alias: list)",
    usage: ["status [--json] [--cached] [--color|--no-color]"],
    options: ["--cached                        Show stored readings; do not query providers", "--color | --no-color", JSON_OPT],
    examples: ["status", "status --cached --json"],
  },
  probe: {
    summary: "Query live quotas now",
    usage: ["probe [<account>] [--force] [--debug] [--json]"],
    options: [
      "--force                         Query even while cooling down after an HTTP 429",
      "--debug                         Include raw provider responses",
      JSON_OPT,
    ],
    examples: ["probe", "probe claude:work --debug"],
  },
  "set-quota": {
    summary: "Record a quota reading by hand",
    usage: ["set-quota <account> <window-id> <used-pct> [--resets-in <5h|7d>]"],
    options: ["--resets-in <duration>          Default: the window's length"],
    examples: ["set-quota claude:work 5h 80% --resets-in 2h"],
  },
  daemon: {
    summary: "Probe quotas in the background",
    usage: ["daemon [--once]"],
    options: ["--once                          Probe once and exit"],
    examples: ["daemon --once"],
  },
  explain: {
    summary: "Show why each account would or would not be picked",
    usage: ["explain [--tier <t>] [--cli <c>] [--json]"],
    options: [TIER, CLI, JSON_OPT],
    examples: ["explain --tier high", "explain --cli claude --json"],
  },
  pick: {
    summary: "Print the best account as JSON",
    usage: ["pick [--tier <t>] [--cli <c>]"],
    options: [TIER, CLI, JSON_OPT + " (always on)"],
    examples: ["pick --tier low"],
  },
  handoff: {
    summary: "Hand this session off to another account",
    usage: ["handoff --summary <markdown> [--move]"],
    options: [
      "--summary <markdown>   What is done, what is left and the exact next step",
      "--move                 Start a new session when this turn ends, on another account",
      "                       if one is free, even below the drain watermark",
      "Run inside a managed session. A session near its limit moves without --move.",
    ],
    examples: [
      'handoff --summary "Tests pass; next: open the PR"',
      'handoff --move --summary "Want a fresh account for the migration"',
    ],
  },
  handoffs: {
    summary: "List unclaimed quota-rollover handoffs",
    usage: ["handoffs [--all] [--json]"],
    options: ["--all                           Every directory, not just this one", JSON_OPT],
    examples: ["handoffs --all"],
  },
  resume: {
    summary: "Continue an unclaimed handoff",
    usage: ["resume [<lease-id>] [--tier <t>] [--cli <c>] [--prompt <text>] [--json]"],
    options: [TIER, CLI, "--prompt <text>                 What to tell the new session", JSON_OPT],
    examples: ["resume", "resume 1a2b3c4d --cli grok"],
  },
  "resume-session": {
    summary: "Open any harness's session on an account with quota",
    usage: ["resume-session <session-id> [--tier <t>] [--cli <c>] [--parent-lease <id>] [--dry-run] [--json]"],
    options: [TIER, CLI, "--parent-lease <id>             Attach as a child of this session", "--dry-run                       Find the session and write the import; start nothing", JSON_OPT],
    examples: ["resume-session 3f9c2a10-77aa-4c1b-9d0e-2b6f1c8e4a55 --dry-run"],
  },
  open: {
    summary: "Pick the best account and open its CLI",
    usage: ["open [--tier <t>] [--cli <c>] [-- <harness args...>]"],
    options: [TIER, CLI],
    examples: ["open", "open --cli claude -- --continue"],
  },
  which: {
    summary: "Show which account, env, args and binary a shim would use",
    usage: ["which <claude|grok|agy|cursor|opencode> [--tier <t>] [--json]"],
    options: [TIER, JSON_OPT],
    examples: ["which claude --tier high"],
  },
  dispatch: {
    summary: "Run work, moving accounts when quota runs out",
    usage: ["dispatch [options] [-- <harness args...>]"],
    options: [
      TIER,
      CLI,
      "--prompt <text>                 Non-interactive when set",
      "--spec-file <path>              Read the prompt from a file",
      "--resume-lease <id>             Continue from a prior lease handoff",
      "--max-rollovers <n>             Most account moves (default: unlimited)",
      JSON_OPT,
    ],
    notes: ["With no prompt, opens an interactive session on the best account."],
    examples: ["dispatch", 'dispatch --tier high --prompt "Fix the failing test"'],
  },
  spawn: {
    summary: "Start a quota-routed child under the current session",
    usage: ["spawn [options] [-- <harness args...>]"],
    options: [
      TIER,
      CLI,
      "--prompt <text>                 First prompt",
      "--spec-file <path>              Read the prompt from a file",
      "--parent-lease <id>             Default: env HUNGRY_AGENTS_LEASE_ID",
      "--terminal-backend <id>         hooks_only | internal | rex (default: hooks_only, or rex inside Rex)",
      "--detach                        Run in the background (required for rex and internal)",
      "--interactive | --headless      Force a TUI or a one-shot run",
      "--no-focus                      Open the Rex window without focusing it",
      "--label <text>                  Rex window label",
      JSON_OPT,
    ],
    notes: ["Inside agy, run spawn from an unsandboxed shell when Rex or ~/.config must be reachable."],
    examples: ['spawn --tier low --prompt "Summarize the diff" --detach', "spawn --tier high --spec-file task.md --cli grok --detach --json"],
  },
  supervise: {
    summary: "Long-running supervisor for a root session (internal backend)",
    usage: ["supervise --root-lease <id>"],
    options: ["--root-lease <id>               Required"],
    examples: ["supervise --root-lease 1a2b3c4d"],
  },
  agents: {
    summary: "Messages and control between parent and child sessions",
    usage: ["agents <send|post|wait|status|tail|close|vacuum|backends> [options]"],
    notes: ['Run "hungry-agents agents <subcommand> --help" for its options.'],
    examples: ["agents status --all", 'agents post --kind result --outcome succeeded --body "done"'],
  },
  "agents send": {
    summary: "Send a message to a session",
    usage: ["agents send --to <lease> --body <text> [options]"],
    options: [
      "--to <lease>                    Required",
      "--body <text>                   Required",
      "--kind <context|nudge|...>",
      "--deliver <mode>",
      "--from-lease <lease>",
      "--metadata-json <json>",
      JSON_OPT,
    ],
    examples: ['agents send --to 1a2b3c4d --kind nudge --body "status?"'],
  },
  "agents post": {
    summary: "Report to your parent session",
    usage: ["agents post --body <text> [options]"],
    options: [
      "--body <text>                   Required",
      "--kind <status|result>",
      "--outcome <succeeded|failed|abandoned>",
      "--spawn-id <id>",
      "--from-lease <lease>",
      "--metadata-json <json>",
      JSON_OPT,
    ],
    examples: ['agents post --kind result --outcome succeeded --body "Tests pass"'],
  },
  "agents wait": {
    summary: "Block until a child posts a result or question, print it, exit",
    usage: ["agents wait [--lease <lease>]"],
    options: ["--lease <lease>                 Default: env HUNGRY_AGENTS_LEASE_ID"],
    notes: ["Non-Claude parents run this as a background command so completion wakes them."],
    examples: ["agents wait"],
  },
  "agents status": {
    summary: "Child health, or every session with --all",
    usage: ["agents status [--root <lease>] [--all] [--done] [--json]"],
    options: ["--root <lease>", "--all                           Every session, by title and terminal", "--done                          Include finished sessions", JSON_OPT],
    notes: ["Lease ids may be shortened to any unique prefix."],
    examples: ["agents status", "agents status --all --done"],
  },
  "agents tail": {
    summary: "A child's recent output, when a backend keeps one",
    usage: ["agents tail --child <lease> [--lines <n>] [--root <lease>] [--json]"],
    options: ["--child <lease>                 Required", "--lines <n>", "--root <lease>", JSON_OPT],
    examples: ["agents tail --child 1a2b3c4d --lines 40"],
  },
  "agents close": {
    summary: "Stop an accepted child and close its window",
    usage: ["agents close --child <lease> [--force] [--json]"],
    options: ["--child <lease>                 Required", "--force", JSON_OPT],
    examples: ["agents close --child 1a2b3c4d"],
  },
  "agents vacuum": {
    summary: "Delete old messages",
    usage: ["agents vacuum [--root <lease>] [--older-than-days <n>] [--no-compact] [--json]"],
    options: ["--root <lease>", "--older-than-days <n>           Default 90", "--no-compact", JSON_OPT],
    examples: ["agents vacuum --older-than-days 30"],
  },
  "agents backends": {
    summary: "List terminal backends",
    usage: ["agents backends [--json]"],
    options: [JSON_OPT],
    examples: ["agents backends"],
  },
  smoke: {
    summary: "Check every harness and terminal backend (offline by default)",
    usage: ["smoke [--json] [--harness <c>] [--backend <ids>|all] [--live] [--live-spawn] [--strict]"],
    options: [
      "--harness <cli>",
      "--backend <ids>|all",
      "--live                          Use real CLIs",
      "--live-spawn                    Start real child sessions (uses quota)",
      "--strict                        Fail on warnings",
      JSON_OPT,
    ],
    examples: ["smoke", "smoke --harness claude --live"],
  },
  doctor: {
    summary: "Health checks",
    usage: ["doctor [--json] [--smoke [smoke options]]"],
    options: ["--smoke                         Run the smoke suite; takes its options (see smoke --help)", JSON_OPT],
    examples: ["doctor", "doctor --smoke --harness grok"],
  },
};

const ALIASES: Record<string, string> = { list: "status", rm: "logout", remove: "logout" };

/** The most specific page named by the leading words of `words`, e.g. "account set". */
export function findHelpPage(words: string[]): string | null {
  const [first, ...rest] = words;
  if (!first) return null;
  const path = [ALIASES[first] ?? first, ...rest];
  for (let n = path.length; n > 0; n--) {
    const key = path.slice(0, n).join(" ");
    if (Object.hasOwn(PAGES, key)) return key;
  }
  return null;
}

export function renderHelpPage(key: string): string {
  const page = PAGES[key]!;
  const block = (title: string, lines: string[] | undefined) =>
    lines?.length ? `\n${title}:\n${lines.map((l) => `  ${l}`).join("\n")}\n` : "";
  const run = (line: string) => (line.startsWith("hungry-agents ") ? line : `hungry-agents ${line}`);
  return (
    `hungry-agents ${key} — ${page.summary}\n` +
    block("Usage", page.usage.map(run)) +
    block("Options", page.options) +
    (page.notes ? `\n${page.notes.join("\n")}\n` : "") +
    block("Examples", page.examples.map(run))
  );
}

/**
 * The page to print for this command line, or null when it is not asking for
 * help. Arguments after `--` belong to the harness.
 */
export function helpRequest(argv: string[]): string | null {
  const dashDash = argv.indexOf("--");
  const own = dashDash === -1 ? argv : argv.slice(0, dashDash);
  const asked = own[0] === "help" ? own.slice(1) : own;
  if (own[0] !== "help" && !own.some((a) => a === "-h" || a === "--help") && !(own[0] === "mcp" && own.length === 1)) {
    return null;
  }
  const firstFlag = asked.findIndex((a) => a.startsWith("-"));
  return findHelpPage(firstFlag === -1 ? asked : asked.slice(0, firstFlag));
}
