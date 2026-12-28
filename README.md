# Hungry Agents

Run your coding agents across all the subscriptions you pay for. Hungry Agents picks the account whose quota expires first, and moves the session to another account before that one runs out.

It works with Claude Code (`claude`), Grok Build (`grok`), Antigravity (`agy`), OpenCode (`opencode`) and Cursor (`cursor-agent`).

![Hungry Agents overview](assets/overview.svg)

## Install

Needs Node.js 22 or newer.

```bash
npm install -g hungry-agents
hungry-agents install      # wraps claude, grok, agy, opencode and cursor-agent; edits your shell startup files
hungry-agents doctor       # checks the setup

# from a checkout instead of npm
npm run install-global
```

Commands for accounts you haven't added go straight to the real CLI.

To leave your shell alone, and start sessions with `hungry-agents open`:

```bash
HUNGRY_AGENTS_SKIP_POSTINSTALL=1 npm install -g hungry-agents
hungry-agents install --no-modify-path
```

## Add your accounts

```bash
hungry-agents login claude work --no-overage    # never spend past included quota
hungry-agents login claude personal
hungry-agents login grok personal
hungry-agents login agy
hungry-agents login cursor team                 # a named account gets its own sign-in; use a private window if your browser is on another account

hungry-agents login opencode studio             # finds the endpoint and API key in your opencode.json
hungry-agents login opencode studio --url http://mac-studio.local:11435 --model omlx/Qwen3.5-122B-A10B-4bit   # or set them yourself
```

**Sessions run without permission prompts by default**, so unattended agents don't stall. They can do anything your user can. To turn prompts back on:

```bash
hungry-agents config set permissions prompt
```

A permission flag you pass after `--` only applies to that CLI. If the session moves to a different one, it runs without the flag, under that account's permission setting. The new session is told which flags were left behind.

## Run sessions

Keep typing `claude`, `grok`, `agy` or `opencode`. To let Hungry Agents choose the CLI too:

```bash
hungry-agents open                          # best account, any CLI
hungry-agents open --cli claude --tier high
hungry-agents dispatch --tier medium --prompt "Add retry backoff and run the tests"   # unattended
hungry-agents pick --tier medium --json     # just tell me which account
```

See where your quota stands:

```bash
hungry-agents status                # live usage for every account
hungry-agents explain --tier high   # why each account would or wouldn't be picked
```

## Roll over

At 85% the agent is told to commit and write a handoff. At 90% it can only finish that. The session then continues on another account, in the same terminal. If every account is out, it waits for the next reset.

You can also ask the agent to "rotate to a new session" at any time.

```bash
hungry-agents handoffs               # handoffs nobody picked up in this repo
hungry-agents resume <lease-id>
hungry-agents resume-session <id>    # reopen a session from any CLI on an account with quota
```

## Separate work and personal

![Which accounts a repository can use](assets/scheduling-tags.svg)

```bash
hungry-agents account set claude:work --tags work
hungry-agents account set claude:personal --tags personal

hungry-agents project tags set work                                   # writes .hungry-agents.toml; commit it
hungry-agents project origin set github.com/acme/product --tags work  # or keep it out of the repo

hungry-agents config set untagged-project-policy allow_all            # let untagged repos use any account
```

## Cap paid overflow

![Order in which quota and paid usage are spent](assets/paid-overflow.svg)

```bash
hungry-agents account set claude:work --max-overage 25   # up to $25 a month, only when every other account is out
hungry-agents account set claude:work --max-overage 0    # included quota only
```

The cap counts sessions run through Hungry Agents, at API list prices. It's an estimate, not your invoice.

## Match the model to the task

| Tier | Typical work | `claude` | `grok` | `agy` | `cursor` | `opencode` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `max` | Architecture | `claude-fable` | `grok-4.7` high | `gemini-4-neon-high` | `grok-4.7-xhigh` | |
| `high` | Specs, review, deep bugs | `opus` | `grok-4.7` medium | `gemini-4-carbon-high` | `grok-4.7-high` | |
| `medium` (default) | Features, fixes | `sonnet` | `composer-2.5` medium | `gemini-4-carbon-medium` | `composer-2.5` | overflow |
| `low` | Exploration, docs, lint | `haiku` | `composer-2.5` low | `gemini-4-hydrogen-low` | `composer-2.5` | first choice |

The tiers are lossy compression: models in the same row have different strengths. Change any of them:

```bash
hungry-agents account model claude:work --tier max --model claude-fable --effort high
hungry-agents config set default-tier high
```

## Delegate to other accounts

An agent can start child sessions on any account and hear back when they finish. Ask it to "spawn a child", or do it yourself from inside a session:

```bash
hungry-agents spawn --tier low --prompt "Triage the failing tests" --detach
hungry-agents agents send --to <child-lease> --body "Skip the flaky ones"
hungry-agents agents status --all
```

A CLI's built-in subagents stay on the parent's account. See [orchestration](docs/ORCHESTRATION.md) and [terminal backends](docs/TERMINAL-BACKENDS.md).

## Share MCP servers

Ask any agent to "add the Linear MCP", or:

```bash
hungry-agents mcp add linear --url https://mcp.linear.app/mcp   # one sign-in, every CLI and account except cursor
hungry-agents mcp status                                        # what each account gets
hungry-agents mcp remove linear
```

Servers follow your work and personal tags. Running sessions need a restart to see a new one.

## Change the limits

```bash
hungry-agents config set warn-at 85%    # when the agent is told to wrap up
hungry-agents config set fuse-at 90%    # when the session rolls over
hungry-agents account set claude:work --hard-limit 80% --concurrency 3
hungry-agents account window grok:work 7d --duration 168h --pacing corridor --target 90%
hungry-agents set-quota grok:work 7d 40%   # Grok Build doesn't report usage, so record it by hand
```

Every command takes `--help`.

## Know what it isn't

- **Not a proxy.** It starts the real CLI with its own sign-in. Your model traffic doesn't pass through it.
- **Not a workspace app.** It has no worktrees, diff review or task board.
- **Not a way to share accounts.** Every account should be your own. Check each provider's terms on using several.
- **Not for Codex.** There's no support for it yet.

| If you want | Look at |
| :--- | :--- |
| Account switching for Claude Code only, with a dashboard and menu bar | [claude-swap](https://github.com/realiti4/claude-swap) |
| Claude or Codex accounts swapped mid-conversation, through a local proxy | [TeamClaude](https://github.com/KarpelesLab/teamclaude) |
| One API endpoint in front of many subscriptions | [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) |
| Claude Code running on other providers' models | [CCS](https://github.com/kaitranntt/ccs) |
| Parallel agents in worktrees, with review | [Orca](https://github.com/stablyai/orca), [Claude Squad](https://github.com/smtg-ai/claude-squad) |
| MCP servers installed across agents, and nothing else | [add-mcp](https://github.com/neondatabase/add-mcp) |
| Skills, plugins and MCP servers pinned in a manifest your team commits | [APM](https://github.com/microsoft/apm) |

Hungry Agents is for moving one task between different CLIs as quota runs out, and for agents that delegate across accounts.

## Uninstall

```bash
hungry-agents uninstall --dry-run                          # list what would go
hungry-agents uninstall                                    # keeps your sign-ins
hungry-agents uninstall --purge-state --purge-profiles     # removes them too
```

For pacing, file locations and what carries over from your own setup, see [how it works](docs/HOW-IT-WORKS.md).
