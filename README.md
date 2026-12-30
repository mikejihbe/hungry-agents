# Hungry Agents

**Use all the coding agent quota you pay for, and keep working when an account runs out.**

If you pay for more than one subscription, one can hit its limit mid-task while quota on another resets unused. Hungry Agents starts each session on the account whose quota expires first, and moves it to another account before that one runs out.

It works with Claude Code (`claude`), Grok Build (`grok`), Antigravity (`agy`), OpenCode (`opencode`), Codex CLI (`codex`) and Cursor (`cursor-agent`).

![One task moving across three accounts as each one reaches 90%](assets/rollover.svg)

## How it works

1. **Pick.** Hungry Agents compares live usage on your accounts and opens the real CLI on the one whose quota expires first.
2. **Work.** You use the CLI as usual. At 85% used, the agent is told to commit and write a handoff.
3. **Roll over.** At 90%, the session continues on the next account, in the same terminal, with the task, transcript and handoff. The next account can be on a different CLI.

If every account is out, the session waits, looking again every 10 minutes until one frees up. [How it works](docs/HOW-IT-WORKS.md) covers the scoring and limits.

## Get started

You need Node.js 22 or newer, and the CLIs you want to use already installed.

> [!WARNING]
> Sessions run without permission prompts by default, so unattended agents don't stall. They can do anything your user can. To turn prompts back on, run `hungry-agents config set permissions prompt`.
> Sessions also skip each CLI's "trust this folder?" dialog, so a new folder's own hooks and MCP servers run without asking. To be asked, run `hungry-agents config set folder-trust prompt`.

```bash
npm install -g hungry-agents

hungry-agents login claude work        # opens Claude's sign-in; "work" is any name you like
hungry-agents login claude personal
hungry-agents login grok personal

hungry-agents open                     # starts a session on the best account
```

Your own `claude`, `grok`, `agy`, `opencode` and `codex` commands stay as they are.

## Use it every day

```bash
hungry-agents open --cli claude                      # best Claude account
hungry-agents dispatch --prompt "Fix the flaky test" # run a task unattended
hungry-agents status                                 # usage on every account
hungry-agents explain                                # why each account would or wouldn't be picked
```

`status` shows what's left and when it resets:

```text
● claude:work       READY     soft-cap · max/high/med/low
  ● 5h             ████████████░░░░░░░░   62.0%  cap 92%               resets   60m
  ● 7d             ████████░░░░░│░░░░░░   41.0%  pace 66.4% · cap 92%  resets  3.0d

● grok:personal     READY     soft-cap · max/high/med/low
  ● 7d             ████░░░░│░░░░░░░░░░░   18.0%  pace 40.7% · cap 92%  resets  5.0d
```

Every command takes `--help`.

## Do more

| To | Read |
| :--- | :--- |
| Keep work and personal accounts apart | [Tag accounts and repositories](docs/GUIDE.md#tag-accounts-and-repositories) |
| Allow some paid usage, up to a cap | [Cap paid overflow](docs/GUIDE.md#cap-paid-overflow) |
| Use cheaper models for simple work | [Match the model to the task](docs/GUIDE.md#match-the-model-to-the-task) |
| Let an agent hand subtasks to other accounts and CLIs | [Delegate to child sessions](docs/GUIDE.md#delegate-to-child-sessions) |
| Add an MCP server once for several accounts | [Share MCP servers](docs/GUIDE.md#share-mcp-servers) |
| Change when sessions roll over | [Change the limits](docs/GUIDE.md#change-the-limits) |
| Remove it | [Uninstall](docs/GUIDE.md#uninstall) |

## Know what it isn't

- **Not a proxy.** It starts the real CLI with its own sign-in. Your model traffic doesn't pass through it.
- **Not a workspace app.** It has no worktrees, diff review or task board.
- **Not a way to share accounts.** Every account should be your own. Check each provider's terms on using several.

If one of those is what you need, see the [alternatives](docs/ALTERNATIVES.md).

## License

[MIT](LICENSE)
