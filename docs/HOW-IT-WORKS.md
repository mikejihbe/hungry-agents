# How Hungry Agents Works

This page covers how Hungry Agents picks accounts, moves sessions and counts spend. To get something done, see the [guide](GUIDE.md).

![Three ways to start a session, and what happens to it](../assets/overview.svg)

## Pick an account

![How an account is picked](../assets/scheduling-logic.svg)

An account is picked when a new process starts: `open`, `dispatch` or `spawn`. Subagents inside a session run on that session's account.

1. **Tags.** Accounts whose tags don't match the repository are out.
2. **Pace.** Long windows, such as 7 days, follow a line from 0% to 90% used, plus a 15% burst allowance. An account ahead of that line rests until the clock catches up.
3. **Expiry.** The rest are ranked by usable headroom divided by hours until reset. 35% left with 45 minutes to go beats 40% left with 4 hours to go.
4. **Warm cache.** An account used in this directory in the last 5 minutes gets a bonus, because a cold account has to read the codebase again.

Readings older than 10 minutes are refreshed first. A `--no-overage` account is not used when its reading is missing or can't be refreshed.

## Roll over

Hooks estimate usage on every tool call, between live readings. A working session gets a new reading in the background every 10 minutes (`probe-interval`), or every 3 once any window of its account is above 75% used, counting the estimate.

| Used | State | What the agent can do |
| :--- | :--- | :--- |
| Below 85% | `ACTIVE` | Everything |
| 85% to 90% | `DRAINING` | Everything. It is told to finish the edit, commit and write a handoff |
| 90% | `WRAPPING_UP` | Four more calls: git status, diff, add, commit and stash, and the handoff |
| 93%, or the calls are used up | `ROLLING_OVER` | Nothing. The session moves |

These are the `warn-at`, `rollover-at`, `grace-calls` and `abort-at` settings. A new account that isn't `--no-overage` gets a 92% limit instead of 90%, and the other two shift with it.

When the turn ends, Hungry Agents stops the CLI and starts the next account in the same terminal, with the original task, the transcript and the handoff. The session keeps its id, so parents and children still reach it. A child that has reported its result is left alone, and a session whose agent said the task is finished (`hungry-agents handoff --done`) ends instead of moving.

## Count paid overflow

Provider dollar meters blend everyone on a team plan, so `--max-overage` keeps its own count. It prices each turn from the transcript at API list prices, and counts only turns taken while a window is at about 100%. The total won't match your invoice line for line.

Prices come from LiteLLM's public list, refreshed weekly, with a copy in the package as fallback. `HUNGRY_AGENTS_SKIP_PRICING_REFRESH=1` turns the refresh off.

## Keep your own setup

Each account has its own config folder. At launch, your global setup is brought in:

| CLI | What comes along |
| :--- | :--- |
| `claude` | `~/.claude/CLAUDE.md`, `settings.json` (with its hooks), `keybindings.json`, and `rules`, `skills`, `agents`, `commands`, `output-styles` and `themes` |
| `grok` | `~/.grok/config.toml` (all but `consent`, which each account answers), `AGENTS.md`, `keybindings.toml`, `lsp.json`, `pager.toml`, `sandbox.toml`, and `hooks`, `rules`, `skills`, `agents`, `commands`, `personas`, `roles`, `workflows` and installed plugins |
| `codex` | `~/.codex/config.toml`, `hooks.json`, `AGENTS.md`, and `rules`, `skills`, `agents`, `commands`, `prompts`, `themes` and installed plugins |
| `cursor` | An account that signs in apart from your others: `~/.cursor/hooks.json`, `mcp.json`, `statusline.sh`, `permissions.json`, `sandbox.json`, `cli-config.json` (all but the sign-in), and `rules`, `skills`, `agents`, `commands`, `hooks` and plugins. Others read `~/.cursor` directly |
| `agy`, `opencode` | They read your global config directly |

Files and folders are linked, not copied, and the links are refreshed at every launch: an edit shows at once, and a new or deleted skill at the next session. Where a link is refused (Windows without Developer Mode), a file is copied and recopied each launch. Settings that have to be combined are rewritten at every launch.

Anything the account's folder already holds is left alone. Your Claude `settings.json` wins over a project's where both set the same key. `CLAUDE_CONFIG_DIR`, `GROK_HOME` and `CODEX_HOME` are respected if you set them.

A Codex account gets its hooks in its own `hooks.json`. Your `config.toml`, our MCP server, the shared ones and the reasoning effort go in `hungry-agents.config.toml`, loaded with `--profile`. Grok has no layer like that, so your settings are merged into the account's `config.toml`: a setting you change follows, and one the account changed itself stays. At launch `codex app-server` is asked to trust our hooks, and those of yours that you have already trusted in Codex. If you pass your own `--profile`, the session has neither your `config.toml` nor the MCP servers from Hungry Agents. Without permission prompts, the folder you start in is marked trusted.

`agy` has no per-account config, so its hooks and MCP server go in `~/.gemini/config`. The hooks do nothing outside a managed session.

## Read usage per provider

- **Claude, Antigravity, Grok:** read live. If a reading fails, record it with `hungry-agents set-quota <account> <window> <pct>`.
- **Cursor**, including `grok` accounts that Cursor bills: read live, against the first-party pool and the billing cycle. If you map a tier to a Claude or Gemini model, bind it to the API pool: `hungry-agents account model cursor:team --tier high --model <id> --windows billing-cycle,billing-cycle-api`.
- **Codex:** read live through `codex app-server`. Windows are whatever your plan reports.
- **OpenCode:** checked for health only. It has no quota.

## Keep models current

A `*` in a model name is its version, so `grok-*` means the newest Grok. Hungry Agents asks `grok`, `agy` and `cursor-agent` for their models once a day per account.

- **No list:** a list that ships with Hungry Agents is used, until the next check 10 minutes later.
- **No match:** the session starts without `--model`, so the CLI's own default runs.
- **Claude:** `fable`, `opus`, `sonnet` and `haiku` already follow the newest version.
- **Accounts from before this:** models still on the old defaults move to the new ones. Any model you chose stays.

## Find the files

These are the macOS and Linux defaults. `hungry-agents config show` prints yours.

| Path | What it holds |
| :--- | :--- |
| `~/.config/hungry-agents/config.toml` | Accounts, windows, tiers |
| `~/.config/hungry-agents/mcp.json` | Shared MCP servers |
| `~/.local/share/hungry-agents/profiles/` | One sign-in folder per account |
| `~/.local/share/hungry-agents/plugins/` | The hooks and plugins each CLI loads |
| `~/.local/state/hungry-agents/quotas/` | Latest usage readings |
| `~/.local/state/hungry-agents/leases/` | Running sessions |
| `~/.local/state/hungry-agents/handoffs/` | Handoffs, kept out of your git worktree |
| `~/.local/state/hungry-agents/overage/` | Paid spend this month |

Messages between sessions are covered in [ORCHESTRATION.md](ORCHESTRATION.md).
