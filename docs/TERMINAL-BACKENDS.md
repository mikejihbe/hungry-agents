# Terminal backends (optional add-ons)

Hungry Agents orchestration is **complete without any terminal integration**.

| Layer | Required? | What it does |
|-------|-----------|--------------|
| **agents.sqlite + hooks** | Yes (core) | Parent↔child messages, drain into `additionalContext`, `agents status` |
| **Terminal backend** | No (add-on) | Where the child TUI runs, PTY nudge wake, optional tail ring log |

Default backend id: **`hooks_only`** — you launch the child yourself (`open`, `dispatch`, tmux, etc.); HA only tracks leases and IPC messages.

## Built-in backends

| Id | Status | Role |
|----|--------|------|
| `hooks_only` | **Available** | IPC only; nudges are hook-delivered unless you add a backend |
| `internal` | **Available** | Per-root supervisor (`supervise`) + PTY children; `agents send --kind nudge` can inject the TUI; tails under `orchestration/{root}/tails/` |

## Optional add-ons

`cmux` and `orca` remain stubs. **`rex`** has an in-tree implementation (see table below). Other ids can still be registered via `registerTerminalBackend()` from optional packages.

| Id | Host | Notes |
|----|------|-------|
| `rex` | [Rex](https://www.superlogical.com/rex/docs) | **In progress:** `rex run` child spawn + `rex send`/`capture` nudge and tail (`--detach` required). Optional `HUNGRY_AGENTS_REX_SESSION` / `HUNGRY_AGENTS_REX_SERVER`. |
| `cmux` | Community / TBD | Same contract as Rex; no Rex dependency |
| `orca` | [Orca](https://orca.dev) | Optional terminal/orchestration host; not bundled in HA |

Add-ons must **not** replace **agents.sqlite** — they only implement:

- `spawn` (optional): return `TerminalSpawnHandle` + opaque `handle_json`
- `deliverNudge`: short terminal wake for `kind: nudge`
- `readTail` (optional): fallback bytes when core `agents tail` is empty
- Telemetry → `activity_state` / `activity_at_ms` on the spawn row (e.g. program status / idle)

## `TerminalBackend` contract

See `src/orchestration/terminal-backends/types.ts`:

- **`available(paths)`** — doctor / spawn checks
- **`deliverNudge(paths, handle, { body, submit })`** — must fail closed with `{ delivered: false, detail }` when not installed
- **`handle_json`** — stored in `spawns.backend_handle_json`; core HA never parses vendor-specific fields except for status display

Register at process start (future optional package):

```typescript
import { registerTerminalBackend } from "hungry-agents/orchestration/terminal-backends/registry";
registerTerminalBackend(myRexBackend);
```

(Export path may change; add-ons are not wired in npm yet.)

## Built-in `internal` flow

```bash
# Optional — spawn auto-starts the supervisor for the root lease when needed
hungry-agents supervise --root-lease <root-lease-id>

hungry-agents spawn --tier medium --prompt "…" --detach --terminal-backend internal
hungry-agents agents send --to <child-lease> --kind nudge --body "continue with tests"
hungry-agents agents tail --child <child-lease>
```

`internal` requires **`--detach`** on spawn. Hooks still deliver all message kinds; PTY injection is only for nudge wake when the supervisor is running.

## Built-in `rex` flow (preview)

Requires Rex installed and `rex ls` succeeding (override binary with `HUNGRY_AGENTS_REX_BIN`).

```bash
# Optional: place child blocks in an existing Rex session
export HUNGRY_AGENTS_REX_SESSION=my-project

hungry-agents spawn --tier medium --detach --terminal-backend rex --prompt "…"
hungry-agents agents send --to <child-lease> --kind nudge --body "status?"
```

Children are started with `rex run --json --keep-open --shell=none`. Nudges use `rex send --submit`; tail fallback uses `rex capture`.

When **`spawn` / MCP `spawn_child`** does not pass `--terminal-backend`, hungry-agents picks **`rex`** automatically if this process is inside a Rex terminal (`REX_BLOCK` + `REX_SERVER` set by Rex) and `rex ls` succeeds. Override with `--terminal-backend hooks_only` or `HUNGRY_AGENTS_TERMINAL_BACKEND`. Rex spawns always run detached (new block).

## Spawn flag

`hungry-agents spawn --terminal-backend hooks_only|internal|…` (see `agents backends`). Default: **`hooks_only`**.

## Validation order

1. agents.sqlite + hooks + status + MCP on **`hooks_only`**  
2. **`internal`** supervisor + PTY nudge + tail  
3. Optional add-on packages (Rex, cmux, Orca)