# Development guidance

Rules for anyone, human or agent, changing hungry-agents.

## Agent-to-agent features work without a terminal backend

Spawning, messaging, delivery, wake-up, status and close must all work with no
Rex and no other terminal backend. A backend may add things on top, such as
windows, titles, placement or tail capture, but nothing may depend on it to
function. Test each feature with no backend.

## Features work across agent harnesses

Every feature must work on each of these:

| Harness | CLI |
| --- | --- |
| Claude Code | `claude` |
| Antigravity | `agy` |
| Grok | `grok` |
| OpenCode | `opencode` |

Cursor (`cursor-agent`) is being superseded by Grok and is not a required target.

The harnesses differ in hooks, permissions and how they take input, so one
harness passing says nothing about the others. A change is done when it works on
all four. If one can't support it yet, say which and why in the PR.

To check this against the real CLIs, run `npm run test:smoke:matrix` from a
managed session. Unit tests and offline smoke cannot show that a harness loaded
our hooks.

## CLI commands are usable by agents

Agents run this CLI as much as people do.

- Every command and subcommand has a page in `src/cli/help-pages.ts`, with
  examples. `--help` prints it and changes nothing.
- An error says what to run or choose next, such as listing the accounts when
  one is not found.
- A command that deletes something takes `--dry-run`.

## It works on anyone's machine

This is software that anyone can install. Never build around one person's setup.

- Resolve locations from the harness's own environment variables and defaults,
  never from a path, account name or installed tool that only your box has.
- Work on macOS, Linux and Windows. Don't assume symlinks, `~` paths without
  spaces, a POSIX shell or a particular terminal; give each a fallback.
- Prefer what a harness documents (a flag, an env var, an import) to relying on
  its file layout, and check it against the real CLI.
- A user's own files are read, never rewritten.
