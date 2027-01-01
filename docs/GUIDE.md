# Hungry Agents Guide

Recipes for specific jobs, once you've [got started](../README.md#get-started). For the reasoning behind them, see [how it works](HOW-IT-WORKS.md).

## Add other accounts

```bash
hungry-agents login agy
hungry-agents login codex work
hungry-agents login cursor team         # use a private window if your browser is on another account
hungry-agents login opencode studio     # finds the endpoint and API key in your opencode.json
hungry-agents login opencode studio --url http://mac-studio.local:11435 --model omlx/Qwen3.5-122B-A10B-4bit   # or set them yourself
```

To sign in again later, pass the full name: `hungry-agents login claude:work`.

`cursor` runs Cursor's own `cursor-agent`. If Grok Build has taken over that command, add your Cursor subscription with `hungry-agents login grok <name>` and sign in with Cursor. The account then reads Cursor's quota and runs Composer on the lower tiers.

## Tag accounts and repositories

![Which accounts a repository can use](../assets/scheduling-tags.svg)

Tag the accounts first:

```bash
hungry-agents account set claude:work --tags work
hungry-agents account set claude:personal --tags personal
```

Then tag each repository, in one of two places:

```bash
hungry-agents project tags set work                                   # writes .hungry-agents.toml; commit it
hungry-agents project origin set github.com/acme/product --tags work  # or keep it out of the repo
```

A tagged account isn't used in an untagged repository. To allow it:

```bash
hungry-agents config set untagged-project-policy allow_all
```

## Cap paid overflow

![Order in which quota and paid usage are spent](../assets/paid-overflow.svg)

```bash
hungry-agents account set claude:work --max-overage 25   # up to $25 a month, only when every other account is out
hungry-agents account set claude:work --max-overage 0    # included quota only
```

If a provider would bill you for extra usage, `login` keeps that account to its included quota. To set that yourself when you sign in, pass `--no-overage`.

The cap counts sessions run through Hungry Agents, at API list prices. It's an estimate, not your invoice.

## Match the model to the task

Pass `--tier` to `open`, `dispatch` or `spawn`:

| Tier | Typical work | `claude` | `grok` | `agy` | `cursor` | `opencode` | `codex` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `max` | Architecture | Fable, high | Grok, xhigh | Gemini Neon, high | Grok, xhigh | | GPT Astra, high |
| `high` | Specs, review, deep bugs | Opus, high | Grok, high | Gemini Carbon, high | Grok, high | | GPT Sol, high |
| `medium` (default) | Features, fixes | Sonnet, medium | Grok, medium | Gemini Carbon, medium | Composer | overflow | GPT Sol, medium |
| `low` | Exploration, docs, lint | Haiku, low | Grok, low | Gemini Hydrogen, low | Composer | first choice | GPT Luna, low |

Models in the same row have different strengths. Each account runs the newest version its CLI offers, checked once a day. Change any of them:

```bash
hungry-agents explain --tier high                                        # shows the exact model each account would run
hungry-agents account model claude:work --tier max --model opus --effort max
hungry-agents account model cursor:work --tier low --model 'grok-*-low'  # * is the newest version
hungry-agents account model grok:work --tier high --model grok-4.6       # stay on one version
hungry-agents config set default-tier high
```

## Pass flags to the CLI

Anything after `--` goes to the CLI as given:

```bash
hungry-agents open --cli claude -- --resume
```

A permission flag passed this way only applies to that CLI. If the session moves to a different one, it runs without the flag, under that account's permission setting. The new session is told which flags were left behind.

## Move or resume a session

Ask the agent to "rotate to a new session" to move before the limit. To pick up work that stopped:

```bash
hungry-agents handoffs               # handoffs nobody picked up in this repo
hungry-agents resume <lease-id>
hungry-agents resume-session <id>    # reopen a session from any CLI on an account with quota
```

A stopped session is resumed under its old lease id, so it keeps its place in the tree: its parent, its children and its unread messages still find it. The parent and any running children are told it is back, and the resumed session is told if its own parent isn't running. `resume` refuses a session that is running, or that it can't tell has stopped; `resume-session` starts a separate copy of one, and says so. Lease records are deleted 7 days after a session ends, and the place in the tree goes with them.

## Delegate to child sessions

Agents are instructed to start subtasks with `hungry-agents`. A child can run on another CLI, and reports to its parent when it finishes. You can also start one yourself from inside a session:

```bash
hungry-agents spawn --tier low --prompt "Triage the failing tests" --detach
hungry-agents agents send --to <child-lease> --body "Skip the flaky ones"
hungry-agents agents status --all
```

See [orchestration](ORCHESTRATION.md) for messages, waiting and closing.

## Watch child sessions

Children run in the background and need no particular terminal. A terminal backend gives them a screen:

| Backend | What you get |
| :--- | :--- |
| `hooks_only` (default) | Messages between agents, with no window |
| `rex` (default inside [Rex](https://www.superlogical.com/rex/docs)) | Each child in its own Rex block |
| `internal` | A built-in terminal for each child, which you can read with `agents tail` |

```bash
hungry-agents agents backends    # which ones work here
hungry-agents spawn --tier low --prompt "Triage the failing tests" --detach --terminal-backend rex
```

See [terminal backends](TERMINAL-BACKENDS.md).

## Share MCP servers

Ask any agent to "add the Linear MCP", or:

```bash
hungry-agents mcp add linear --url https://mcp.linear.app/mcp   # one sign-in, every CLI and account except cursor

hungry-agents mcp add linear --url https://mcp.linear.app/mcp --tags work       # only accounts tagged work
hungry-agents mcp add linear --url https://mcp.linear.app/mcp --tags personal   # same server, separate sign-in

hungry-agents mcp status                                        # what each account gets
hungry-agents mcp remove linear
```

Without `--tags`, a server gets the tags of the project you're in. In an untagged project, every account gets it. Running sessions need a restart to see a new one.

## Change the limits

```bash
hungry-agents config set warn-at 85%        # when the agent is told to wrap up
hungry-agents config set rollover-at 90%    # when the session rolls over
hungry-agents account set claude:work --hard-limit 80% --concurrency 3
hungry-agents account window grok:work 7d --duration 168h --pacing corridor --target 90%
hungry-agents set-quota grok:work 7d 40%    # record usage by hand if a live reading fails
```

## Script the account choice

```bash
hungry-agents pick --tier medium --json     # prints the account it would use, and starts nothing
```

## Check the setup

```bash
hungry-agents doctor
hungry-agents install    # puts back missing hooks or the agent skill; also removes the shims older versions put on your PATH
```

To run from a checkout instead of npm, use `npm run install-global`.

## Uninstall

```bash
hungry-agents uninstall --dry-run    # list what would go
hungry-agents uninstall              # keeps your config, sign-ins and history
hungry-agents uninstall --purge      # removes those too
npm uninstall -g hungry-agents
```
