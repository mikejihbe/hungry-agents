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
| Codex CLI | `codex` |

A `cursor` account runs Cursor's own `cursor-agent` and is not a required
target. Where Grok Build has taken over that name, a Cursor subscription is a
`grok` account, and its sign-in says that Cursor bills it.

The harnesses differ in hooks, permissions and how they take input, so one
harness passing says nothing about the others. A change is done when it works on
all five. If one can't support it yet, say which and why in the PR.

To check this against the real CLIs, run `npm run test:smoke:matrix` from a
managed session. Unit tests and offline smoke cannot show that a harness loaded
our hooks.

## Each account keeps its own sign-in

Two accounts of one harness must never share a sign-in, including when a session
on one starts work for the other and passes its environment down. Get a harness's
folder and environment from `src/harness/account-home.ts`, start from
`unsignedEnv()` rather than `process.env`, and add a row to
`test/account-isolation.test.ts` for each new place that runs a harness for an
account.

## When a new model appears

Accounts name a model family, and each CLI's own list fills in the version, so a
new version needs no release. `*` in a model name is the version: `grok-*`,
`gemini-*-neon-high`. Claude's aliases (`opus`) do the same job.

`npm run test:smoke:live` compares each account's models with what its CLI lists,
and warns `<account>:models:new` when the CLI lists one we have not seen. Then:

1. Add the ids to `src/config/known-models.json`. It stands in for a CLI's list
   when that can't be read. Remove ids the CLI no longer lists.
2. If it is a new family, or a name whose version moved, decide whether a tier in
   `HARNESS_DEFAULTS` (`src/config/mutate.ts`) should use it. Never put an exact
   version there, or a `fast` variant: those cost more for the same model.
3. Add its price to `src/pricing/fallback.json`, spelled as the CLI lists it.
4. Run `npm run test:smoke:matrix`. Its `model_turn` checks run a turn on every
   tier, because a CLI can refuse a name that looks right.

## CLI commands are usable by agents

Agents run this CLI as much as people do.

- Every command and subcommand is one `command({…})` entry in
  `src/cli/commands/`, which holds its options, help and examples. `--help`
  prints that and changes nothing.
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

## Keep the code small

A cleanup in December 2026 removed a third of `src` and 40% of `test` with every
feature intact. These are the habits that had let it grow.

- **One home per fact.** What differs between harnesses is a row in a table keyed
  by harness, such as `LAUNCH_SETUP` or `HARNESS_DEFAULTS`. Add a row there
  rather than another `if (cli === …)`. Derive help text, key lists and
  validation from the definition they describe.
- **Search, then write.** Look for an existing helper before adding one. When a
  second copy of something appears, move it to a shared place in the same change.
- **Limits are checked.** ESLint holds `src` to 500 lines a file and, per
  function, 60 statements, 5 parameters and a complexity of 10.
  `eslint-suppressions.json` counts the older functions over the limit, and only
  shrinks. Never add to it: split the new function with a table or early returns.
  After simplifying an old one, run `npx eslint . --prune-suppressions`.
- **Imports point down.** `docs/principles.md` lists the layers in `src`, and
  `npm run check` fails on an import that points up. Its message says what to do
  instead.
- **Coverage is checked.** `npm run coverage`, part of `npm run check`, runs the
  tests and fails when lines or branches of `src` fall below
  `coverage-floor.json` (on macOS, where it was measured), or when tests run less than 90% of the lines changed
  since `origin/main`. Raise the floor when coverage rises, staying 0.2 under what
  is measured because lock races move it a little; lowering it fails. Don't write
  a test only to raise the number.
- **The checks run before code leaves.** `npm install` sets the clone's hooks
  to `.githooks`, whose pre-push hook runs `npm run check`; GitHub Actions runs
  it on every pull request.
- **Parameters need two callers.** Add an option, callback or type parameter when
  two callers in `src` pass different values. The same goes for a new file or
  interface with one use.
- **Check at the edge, then trust the type.** Config files, harness payloads and
  HTTP answers are checked where they are read. Code past that point takes the
  type as true, with no second round of `typeof`, casts and fallbacks.
- **Replacing includes deleting.** The change that adds the new path removes the
  old one, with its exports, tests and docs. Every export has an importer.
- **Tests start from `sandbox()`** in `test/helpers.ts`, which gives a throwaway
  install, accounts, leases, quota readings and fake CLIs. The same behaviour
  with other inputs is a row in a table. Keep a test if it can fail when every
  other test passes.

## Formal verification

Changes to quota rollover, hooks, rotation, mail delivery, file locks or paid-overflow
accounting (`src/scheduler/rollover-*`, `src/scheduler/engine.ts`, `src/hooks/`,
`src/handoff/`, `src/session/rotation.ts`, `src/launch/session-entry.ts`,
`src/state/`, `src/overage/`, `src/orchestration/db.ts`) are checked by
`.agents/skills/verify-quota-rollover/SKILL.md`. Read and run it when you touch
those files, and advance its sync commit once the verification matches the code.
CI runs it on every pull request, as `npm run verify`.

Before you finish, reread the diff and delete each part the feature works
without. Shorter names and denser lines don't count: fewer ideas do. Give the net
line change in `src` in the PR, and say what the lines buy if it is large.
