# Import rules

`npm run layers`, part of `npm run check`, fails on an import that breaks these
rules. The rules are in `.dependency-cruiser.json`, and each one's comment says
what to do instead.

## Layers

A file imports from its own row and the rows below it. Type-only imports count.

| Layer | In `src` | Holds |
| --- | --- | --- |
| CLI | `cli` | Arguments, commands and what they print |
| Checks | `smoke` | `doctor` and the smoke runs |
| Sessions | `launch`, `session`, `orchestration`, `hooks`, `mcp` | Starting, moving and connecting live agents |
| Policy | `collectors`, `overage`, `scheduler`, `handoff` | Reading quota and deciding what to do about it |
| Stores | `state`, `config`, `pricing` | Files on disk |
| Leaves | `types.ts`, `paths.ts`, `jsonl.ts`, `files.ts`, `harness`, `git`, `project` | What everything else can use |

Four more rules:

- Nothing in `src` imports an entry point, meaning a program that
  `scripts/build.mjs` bundles. Loading one runs it.
- `src` never imports `test`.
- No import cycles between files.
- Only `terminal-backends` imports the Rex files, apart from one check in the
  session preamble. The rest calls `TerminalBackend`,
  so that it works with no backend.

The five session folders import each other, so they are one layer. Launching a
session writes its hooks and MCP config, and a hook or an MCP tool can launch
another session. The cycle rule still holds between their files.

A new folder goes in a row, here and in the rules. Until it does, leaves, stores
and policy can't import it.

## No hexagonal layering

We don't put ports and adapters between the logic and the outside world.

- The outside world is most of the product: CLIs to start, config files to
  write, processes to watch. Little logic would be left inside the hexagon.
- What varies already has one seam each: a table row per harness, and
  `TerminalBackend` per terminal. A port with one implementation is an
  interface with one use, which `AGENTS.md` rules out.
- Tests don't need fake ports. `sandbox()` runs the real code on a throwaway
  install with fake CLIs, which also covers the file formats and arguments
  where the bugs are.

Reconsider if a store gets a second implementation, or if policy has to run
somewhere without a file system.
