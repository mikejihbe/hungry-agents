# Hungry Agents

AI coding subscriptions reset on rolling 5-hour and 7-day clocks. Unused quota disappears at reset, while pushing a single work account past 100% triggers paid overages.

Hungry Agents routes your sessions across multiple accounts and harnesses (`claude`, `grok`, `agy`, `cursor`, and local `opencode`) to spend your next-to-expire quota first, pace weekly pools across the full week, and wrap up work at 90% before extra-usage billing starts.

![Hungry Agents scheduling logic](assets/scheduling-logic.svg)

## Install and sign in

Install globally from npm (requires Node.js 22 or newer for orchestration SQLite):

```bash
npm install -g hungry-agents
```

From a source checkout:

```bash
npm run install-global
```

(`install-global` = build + `npm install -g . --force …`. Without **`--force`**, npm often prints `up to date` and **leaves an old global `dist/`** at the same version.)

Or manually:

```bash
npm run build
npm install -g . --force --allow-scripts=hungry-agents,node-pty
```

**npm 11+** blocks lifecycle scripts on global installs unless you allow them. Without `--allow-scripts`, `prepare` never runs, `dist/` is not built (`dist/` is gitignored), and the global `hungry-agents` binary stays stale or missing. `postinstall` also skips, so run `hungry-agents install` once to add PATH shims.

To allow global installs without passing the flag every time:

```bash
npm config set allow-scripts=hungry-agents,node-pty --location=user
```

Or build first and skip scripts entirely (you must run `hungry-agents install` yourself):

```bash
npm run build && npm install -g . --ignore-scripts && hungry-agents install
```

Global installation places `hungry-agents` and per-harness wrappers (`~/.local/share/hungry-agents/shims`) onto your `PATH` and links the `hungry-agents` skill into `~/.agents/skills/` (distinct from Orca's `orchestration` skill).

The installer adds a block to the end of your shell startup files that moves the shims to the front of `PATH`. If another tool later prepends its own directory, `hungry-agents doctor` warns, and `hungry-agents install` moves the block back to the end.

Sign in to each account you pay for. Each login runs inside an isolated profile directory, polls your live usage immediately, discovers that account's active quota windows, and turns on strict overage protection automatically when paid extra usage is enabled on the account:

```bash
hungry-agents login claude work --no-overage
hungry-agents login claude personal
hungry-agents login grok work --no-overage
hungry-agents login grok personal
hungry-agents login agy
hungry-agents login cursor team
hungry-agents login opencode studio --url http://mac-studio.local:11435 --model omlx/Qwen3.5-122B-A10B-4bit
```

Notes: `login opencode` without `--url` auto-detects the endpoint (and API key) from your local `~/.config/opencode/opencode.json`, so a working local `opencode` setup registers with one command; `--url`/`--api-key`/`--model` override. A named `cursor` login (`login cursor team`) signs into an isolated per-account credential store — cursor-agent has no profile flag, so Hungry Agents uses its file credential store (`AGENT_CLI_CREDENTIAL_STORE=file`) in a redirected per-account home dir, and the browser login should use the account you intend (a private window if your browser is already signed in elsewhere). An unnamed `cursor` login keeps sharing the machine-wide `cursor-agent` sign-in (OS keychain). Every `grok` account is isolated via `GROK_HOME` (auth, hooks, and sessions per profile) and signs in through the unified Cursor/x.ai flow — see [Grok Build (unified CLI)](#grok-build-unified-cli).

**Permission prompts are off by default.** Sessions launched through hungry-agents run shell commands and edit files without asking (`--dangerously-skip-permissions` for `claude` and `agy`, `--always-approve` for `grok`, `--auto` for `opencode`, `--force` for `cursor`), so unattended agents don't stall. They can do anything your user can. To keep each harness's own checks, run `hungry-agents config set permissions prompt`, or set `permission_mode = "prompt"` on one account in `config.toml`. A permission flag you pass yourself wins on the harness you passed it to. It is not a restriction hungry-agents enforces: args after `--` are not translated, so a session that moves to another harness runs without them, under that account's permission setting. The new session and its parent are told which flags were left behind.

An account profile keeps your own global setup. At each launch, a `claude` profile's `CLAUDE.md` imports `~/.claude/CLAUDE.md`, and the entries of `~/.claude/{rules,skills,agents,commands}` and `keybindings.json` are linked in. A `grok` profile gets the same links for `~/.grok/{AGENTS.md,rules,skills,agents,commands}`. Anything the profile already holds is left alone. Your Claude `settings.json` (hooks, permissions, env, plugins) is passed with `--settings`, so where it sets the same key as a project's settings, yours wins. If you set `CLAUDE_CONFIG_DIR` or `GROK_HOME` yourself, that directory is used in place of the default. Where symlinks are refused, files are copied and refreshed at each launch. `~/.grok/config.toml` and `~/.grok/hooks/` are not shared. `agy` and `opencode` read your global config without any of this.

Check your live meters and setup health:

```bash
hungry-agents status              # live probe all accounts, then print meters
hungry-agents status --cached     # read cached probes only (no network)
hungry-agents probe               # refresh meters without the status table
hungry-agents doctor
```

`dispatch`, `pick`, and shim launches still re-probe only when an included-only account’s cached meters are stale; `status` (without `--cached`) always polls live first.

## Spend expiring quota first

Every launch runs through three checks:

- **Gate on the weekly pace corridor.** Hungry Agents tracks a linear burndown line from `0%` to `90%` across long windows (such as 7-day pools), plus a configurable `+15%` burst allowance for heavy sprint days. An account burning ahead of that corridor rests until its elapsed clock catches up, preserving budget for later in the week. Accounts flagged with `--no-overage` fail closed whenever quota data is missing or unreadable; before routing a session (`pick`, `dispatch`, or a shim launch), Hungry Agents automatically re-probes stale meters (older than 10 minutes by default) and only refuses routing if that live fetch fails.
- **Pick the fastest-expiring headroom.** Among eligible accounts, Hungry Agents divides usable headroom by the hours left until that account's soonest reset. An account with `35%` left resetting in 45 minutes (`46.7%` per hour) runs ahead of an account with `40%` left resetting in 4 hours (`10.0%` per hour). One exception applies: if your current directory already holds a warm prompt cache from the last 5 minutes (up to ~80k tokens), Hungry Agents stays on that account while below `90%` rather than paying full token weight to re-read the codebase on a cold account.
- **Wrap up at 90% and roll over.** Lifecycle hooks attach to each session at launch and add a pessimistic burn estimate on every tool step between live polls:
  - **Below 85% (`ACTIVE`):** All tools run normally.
  - **85% to 90% (`DRAINING`):** A hook warns the agent to finish its current atomic edit, commit or stash, write its handoff note, and stop.
  - **At 90% (`WRAPPING_UP`, 4 calls max):** Source edits, builds, test runners, and subagents are blocked. Only `git status/diff/log/add/restore/stash/commit` and writing the session's dedicated handoff file (`~/.local/state/hungry-agents/handoffs/<lease-id>.md`) are permitted, preventing uncommitted litter while capping final token burn below `100%`.

A session does not have to reach the fuse to move. Once draining, recording a handoff (`checkpoint_handoff`, `hungry-agents handoff --summary "…"`, or writing the file) moves it when the turn ends, and an agent that stops without one is sent back once to write it. A child that has posted its result is left alone until its parent sends it more work. Telling the agent "rotate to a new session" does it too: it runs `hungry-agents handoff --move` (or `move` on the tool), which works on any managed session at any time, taking another account if one is free.

When a session reaches the fuse, the wrapper around it saves a handoff, stops the harness and starts an eligible account on any harness in the same terminal. The session keeps its lease id, so its parent and children still reach it. If no account has quota, it sleeps and says when it will check again (`no quota available, checking again in 5h12m at 10:56PM PDT when claude:personal regains quota`). `resume-session`, `resume` and `dispatch` wait the same way.

## Scheduling tags (work vs personal)

Optional **tags** on accounts and git projects let routing pick the right profile when you mix work and personal CLIs on one machine. Untagged accounts stay universal (eligible everywhere unless you tighten policy).

```bash
hungry-agents login claude work --tags work
hungry-agents login claude personal --tags personal

# Committed team policy at repo root (preferred)
hungry-agents project tags set work

# Or global config by normalized origin (same id on every machine)
hungry-agents project origin set github.com/acme/product --tags work
```

**Project identity** is `remote.origin.url` normalized to `github.com/org/repo` (not a hash of `.git`). Tags resolve in order:

1. `<repo>/.hungry-agents.toml` (`tags = ["work"]`)
2. `[[projects]]` entries in `~/.config/hungry-agents/config.toml` matching that origin

**Matching:** tagged project + tagged account requires overlapping tags. Tagged project + untagged account is allowed unless `tagged_projects_require_tagged_accounts` is true.

When **some accounts have tags** but the **current repo has none**, Hungry Agents warns and defaults to `untagged_project_policy = "untagged_accounts_only"` (only untagged accounts run). Alternatives: `allow_all` or `deny`. Use `hungry-agents explain` / `pick --json` for `project_scope` and `scope_warning`, or `hungry-agents doctor` in the repo.

## Paid overflow budget (`--max-overage`)

On shared team subscriptions, Hungry Agents does **not** trust provider-reported monthly overage dollars — those meters blend everyone's usage. Instead, `--max-overage <usd>` enforces a **local** monthly cap on API-list-price spend attributed to sessions launched through that account's isolated profile.

```bash
# Included quota only (fuse at 90%; same as --no-overage strictness)
hungry-agents account set claude:work --max-overage 0

# Spend included pools on every other account first; use claude:work paid overflow only as last resort
hungry-agents account set claude:work --max-overage 25
```

Behavior:

1. **Included stage (primary):** The account competes normally until it hits the configured `hard_limit` (usually 90%). Other accounts with headroom always win scheduling.
2. **Paid overflow stage (last resort):** Only when no eligible account can serve the requested tier *and* this account's subscription windows are pinned at ~100%, Hungry Agents re-admits it and counts **overage-priced turns** toward the monthly ledger:
   - Hooks read `transcript_path` from Claude Code hook stdin and price input/output/cache tokens from a catalog.
   - Turns while windows are still inside included quota count as **$0** toward the ledger, even if API-equivalent cost is high.
   - **Drain** warns near `min(85% of cap, cap − $2)`; **fuse** trips at the dollar cap (same git-safe wrap-up as the 90% included fuse).
3. When a 5-hour or 7-day window resets below the fuse watermark, the account drops back to included-only accounting automatically.

**Pricing catalog:** A versioned table ships in the package as fallback. On each CLI run, if the on-disk cache (`~/.local/state/hungry-agents/pricing-cache.json`) is older than one week, Hungry Agents attempts to refresh from LiteLLM's public price list. If refresh fails, a warning is logged and the bundled fallback is used. Set `HUNGRY_AGENTS_SKIP_PRICING_REFRESH=1` to disable background refresh.

`hungry-agents status` shows `paid-overflow=$<attributed>/<cap> (<YYYY-MM>)` per account. Attributed spend is also stored in `~/.local/state/hungry-agents/overage/<account>.json`.

This is **API-list-price attribution for your profile's sessions**, not a guarantee of matching Anthropic's or xAI's invoice line items.

## Route by task difficulty

Tasks request one of four capability tiers (`max`, `high`, `medium`, or `low`):

| Tier | Typical Work | Claude (`claude`) | Grok Build (`grok`) | Antigravity (`agy`) | Cursor (`cursor-agent`) | Local Inference (`opencode`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `max` | Problem definition, architecture | `claude-fable` (`high`) | `grok-4.7` (`high`) | `gemini-4-neon-high` | `grok-4.7-xhigh` | Not eligible |
| `high` | Spec writing, code review, deep bugs | `opus` (`high`) | `grok-4.7` (`medium`) | `gemini-4-carbon-high` | `grok-4.7-high` | Not eligible |
| `medium` | Feature implementation, standard fixes | `sonnet` (`medium`) | `composer-2.5` (`medium`) | `gemini-4-carbon-medium` | `composer-2.5` | Overflow when cloud corridors fill |
| `low` | Repo exploration, test triage, docs, lint | `haiku` (overflow) | `composer-2.5` (`low`, overflow) | `gemini-4-hydrogen-low` (overflow) | `composer-2.5` (overflow) | Primary target (`Qwen3.5-122B`) |

Model tiers across providers are lossy compression — `opus`, `grok-4.7`, and `gemini-4-carbon-high` have different strengths on a given codebase, and some plans enforce separate weekly sub-caps by model family (Claude's separate Fable limit `7d-fable`, or Antigravity's separate `3p-5h` / `3p-weekly` pool if you map a tier to `claude-opus-5-5-high` or `claude-sonnet-5-5-medium`). Override any tier's model, effort, or window binding per account with `hungry-agents account model`.

Cursor usage is polled live. Hungry Agents reads the access token for each account — isolated (named) accounts use their own profile `auth.json`; shared accounts use whatever `cursor-agent` holds (`~/.config/cursor/auth.json`, the macOS keychain, or the IDE database) — and calls Cursor's dashboard usage endpoint, the same read-only call the Cursor dashboard makes. The response splits included usage three ways: the overall billing cycle, a first-party pool (Auto, Composer, and the Cursor Grok models), and an API pool for the remaining named models. Cursor's defaults pace against the first-party pool plus the overall cycle — Grok 4.7 at max/high, Composer 2.5 at medium/low, since Composer costs a quarter of Grok per token. If you override a tier to a named Claude/Gemini model, rebind its windows with `hungry-agents account model cursor:team --tier high --model <id> --windows billing-cycle,billing-cycle-api`.

### Grok Build (unified CLI)

`grok` accounts target the unified Grok Build CLI (2.x — the binary that merged the Grok CLI and `cursor-agent`). Each account is isolated through `GROK_HOME`: the sign-in (`$GROK_HOME/auth.json`), the quota fuse hooks (`$GROK_HOME/hooks/`), and sessions all live inside the profile dir. Sign-in goes through the unified Cursor/x.ai account flow (some pages will say Cursor); legacy x.ai logins from Grok CLI 1.x do not carry over, so re-run `hungry-agents login grok <name>`. Note: the unified CLI removed the `_x.ai/billing` usage RPC that 1.x exposed, so live grok quota polling currently reports `unsupported` — record grok usage with `hungry-agents set-quota grok:<name> <window> <pct>` until a new endpoint is available.

## Dispatch and resume work

Your existing commands (`claude`, `grok`, `agy`, `cursor-agent`, `opencode`) work unchanged in any terminal, multiplexer, or editor terminal pane. When you haven't registered an account for a tool yet, its wrapper passes straight through untouched.

To route across harnesses automatically or roll long tasks across accounts when one hits `90%`:

```bash
# Run standalone with automatic cross-account rollover on exit code 75:
hungry-agents dispatch --tier medium --prompt "Implement the retry backoff and run unit tests"

# Pick the winning account and open its CLI interactively:
hungry-agents open --tier medium

# Query the winning account as JSON from scripts or skills:
hungry-agents pick --tier medium --json

# List or resume unclaimed per-session handoffs in the current repository:
hungry-agents handoffs
hungry-agents resume <lease-id>
```

Inside a running session, Hungry Agents exposes MCP tools for quota (`budget_status`, `checkpoint_handoff`, `recommend_next`) and, for parent/child sessions, orchestration IPC (`spawn_child`, `post_to_parent`, `send_to_child`, `close_child`, `children_status`).

## Spawn and IPC (multi-session, no task DAG)

When work should run on **another leased session** (different account or harness), use **spawn + agents** — not in-process subagents. All workstreams share `{stateDir}/orchestration/agents.sqlite` (indexed by `root_lease_id`); **hooks** deliver unread mail into `additionalContext`. Default is `hooks_only` (no multiplexer). Optional [terminal backends](docs/TERMINAL-BACKENDS.md) include built-in **`internal`** (supervisor + PTY nudge) or future Rex/Orca add-ons. `agents status --all` is the global operator view. Continuation on another account uses **handoff + resume/dispatch**, not replay from `agents.sqlite` — see [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md).

```bash
hungry-agents spawn --tier medium --prompt "Implement X" --detach   # parent lease in env
hungry-agents agents send --to <child-lease> --body "Implement X" --kind context
hungry-agents agents post --body "Tests green, opening PR" --kind status
hungry-agents agents status --json
```

Design rationale and roadmap: [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md). Agent skill: `orchestration` (installed with `hungry-agents install` when linked from a checkout).

**Where routing happens:** at **new process launch** — a PATH shim, `hungry-agents dispatch`, or `hungry-agents pick` followed by a fresh CLI invocation. In-process subagents (Claude Code `Task`, Cursor subagents, and similar) run on the **parent session's account and credentials**; they do not get a separate Hungry Agents lease. To spend the next account or harness, start a **new** shimmed session (`hungry-agents dispatch`, another terminal, or shell out to `hungry-agents pick --json` and launch the chosen CLI). Shared state between those sessions is the git worktree plus optional handoff files under `~/.local/state/hungry-agents/handoffs/`, not a live channel between CLIs.

## Tune policy and windows

Every setting is editable from the command line without hand-editing configuration files:

```bash
# Global watermarks and polling intervals
hungry-agents config show
hungry-agents config set warn-at 85%
hungry-agents config set fuse-at 90%
hungry-agents config set default-tier medium

# Per-account limits and overage guards
hungry-agents account set claude:work --no-overage --hard-limit 90% --burst 15%
# Allow up to $25/month of paid API-priced overflow on this profile (last resort)
hungry-agents account set claude:work --max-overage 25

# Custom rolling or calendar windows (if a provider changes from 5h/7d to 24h or monthly)
hungry-agents account window grok:work 7d --duration 168h --pacing corridor --target 90%

# Per-tier model overrides
hungry-agents account model claude:work --tier max --model claude-fable --effort high
hungry-agents account model agy:default --tier high --model claude-opus-5-5-high --windows 3p-5h,3p-weekly

# Debugging and dry-run routing traces
hungry-agents explain --tier high
hungry-agents which claude --tier high
hungry-agents probe --debug
```

## Shared MCP servers

Ask any agent: "add the Linear MCP". It is added for every agent and account, a browser opens once if the server needs a sign-in, and sessions have it after a restart. The agent asks your permission first.

Running a harness's own `claude mcp add` (or `agy`, `grok`, `opencode`) adds the server here too, and says so. From a plain terminal that needs the shims to come first on your `PATH`.

The same from the command line:

```bash
hungry-agents mcp add linear --url https://mcp.linear.app/mcp
hungry-agents mcp list
hungry-agents mcp status   # what each account gets, and what hides what
hungry-agents mcp login linear
hungry-agents mcp remove linear
```

Servers follow your work and personal tags: one added from a `work` account or project reaches only `work` accounts (`--tags` overrides this), and each scope has its own sign-in. An account with no tags gets only untagged servers. Sign-ins and `mcp.json` are readable only by you. Cursor does not get shared servers.

## Inspect state or uninstall

Configuration and runtime state live in plain files you can inspect with `cat` or `jq`:

- `~/.config/hungry-agents/config.toml` — Registered accounts, window rules, and model tiers.
- `~/.local/share/hungry-agents/profiles/` — Isolated per-account authentication directories (`0700` permissions).
- `~/.local/state/hungry-agents/quotas/<account>.json` — Latest polled usage percentages and reset timestamps.
- `~/.local/state/hungry-agents/leases/<lease-id>.json` — Active session process IDs, fuse state, remaining wrap-up calls, and turn deltas recorded since the last poll.
- `~/.local/state/hungry-agents/handoffs/<lease-id>.md` — Per-session rollover handoffs (kept outside git worktrees so `git status` stays untouched).
- `~/.local/state/hungry-agents/overage/<account>.json` — Month-to-date attributed paid-overflow spend for `--max-overage`.
- `~/.local/state/hungry-agents/pricing-cache.json` — Optional refreshed API price catalog (weekly TTL).

To remove the `PATH` wrappers, shell startup block, and background poller while keeping your saved logins in `profiles/`:

```bash
hungry-agents uninstall
```

Pass `--purge-state` and `--purge-profiles` to `hungry-agents uninstall` (or `hungry-agents logout <account> --purge` for a single slot) to delete local state and credentials as well.

`uninstall` and `logout` take `--dry-run` to list what they would remove. Every
command and subcommand takes `--help`, with examples.
