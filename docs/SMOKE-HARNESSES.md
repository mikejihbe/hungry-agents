# Harness smoke tests (all CLIs)

Hungry Agents ships a **smoke runner** for every harness (`claude`, `grok`, `agy`, `cursor`, `opencode`) and terminal backend (`hooks_only`, `rex`, `internal`).

## Commands

```bash
# Offline (CI-safe): doctor + artifacts + backend registration
hungry-agents smoke --json

# Live: hook SessionStart subprocesses + Rex reachability (needs parent lease for hooks)
hungry-agents smoke --live --json

# Live spawn matrix: real detached spawns per harness × backend (heavy; needs parent lease)
hungry-agents smoke --live-spawn --backend hooks_only,rex --json

# Full matrix with post-spawn validators (marker in output, spawn DB, Rex block_id, agents result)
export HUNGRY_AGENTS_LEASE_ID=<parent-shim-lease>
hungry-agents smoke --matrix --backend hooks_only,rex --matrix-output /tmp/matrix.json

# Same as dedicated entry (writes JSON to $TMPDIR by default)
node dist/smoke-live-matrix.mjs --spawn-timeout-ms 240000

# Lighter spawn without preamble hook checks
hungry-agents smoke --live-spawn --validate-spawn --skip-preamble --backend rex

# Same via doctor
hungry-agents doctor --smoke --live --json
```

npm:

```bash
npm run test:smoke          # offline JSON
npm run test:smoke:live     # live (set HUNGRY_AGENTS_LEASE_ID first)
npm run test:smoke:matrix   # live matrix + validators (needs lease; unsandboxed)
```

## Modes

| Mode | What it validates |
|------|-------------------|
| **offline** (default) | Config readable, skill link, dist bundles, doctor upstream binaries, per-harness accounts/artifacts, agy hooks+MCP files, backend registry |
| **--live** | Above + backend availability, `resolveSpawnTerminalBackend`, hook.mjs SessionStart per claude/grok/agy when `HUNGRY_AGENTS_LEASE_ID` set |
| **--live-spawn** | Above + `hungry-agents spawn --detach` for each harness × backend (skips unavailable backends; `internal` skipped in matrix—test manually) |
| **--matrix** | Preamble (`--live` hooks) then `--live-spawn` with **`--validate-spawn`** (polls child output for `SMOKED-<harness>`, spawn row, Rex `block_id`, lease EXITED, `agents` result) |
| **--validate-spawn** | With `--live-spawn`: run post-spawn checks after each detach spawn |
| **child introspection** | Each validated spawn adds `matrix:*:child_bundle` and a `child_sessions[]` entry: `ChildSessionStatus`, up to 8k terminal text, `result_message`, `parent_mail_preview.hook_context_block` (same as hook drain), `quota_probe`, `cli_hints` |

## Output for agents

Text mode prints `agent_feedback` markdown (failures + hints). JSON includes `checks[]` with stable `id`, `severity`, `hint`, and `evidence` for automated iteration.

## Environment

- Run from an **unsandboxed** shell when probing Rex or when agy blocks `~/.config` (EPERM).
- **Parent lease:** export `HUNGRY_AGENTS_LEASE_ID` from a shim parent before `--live` / `--live-spawn`.
- Filter: `--harness agy` or `--backend rex,hooks_only`.
- **Spawn poll:** `--spawn-timeout-ms` (default 180000), `--spawn-poll-ms` (default 2500), or `HUNGRY_AGENTS_SPAWN_TIMEOUT_MS`.
- **Artifacts:** `--matrix-output path` or matrix CLI default under `$TMPDIR`; JSON includes full `checks[]`, top-level **`child_sessions[]`** (status, terminal output, result body, parent hook-drain preview, optional quota probe), and `agent_feedback` for agent loops.
- **Faster matrix:** `--no-child-quota-probe` skips per-child `probeSingleAccount` (agy `usage --json`, etc.).

## CI vs laptop

- `npm test` — unit + integration tests (fake Rex, hook drain, no live CLIs).
- `npm run test:smoke` — offline smoke only (no network, no spawns).
- Laptop / agent loop — `--live` and `--live-spawn` after `install-global`.

## Matrix reference

| Harness | Hooks smoke | MCP / plugins | Spawn notes |
|---------|-------------|---------------|-------------|
| claude | SessionStart | plugin `.mcp.json` | `--plugin-dir` via shim |
| grok | SessionStart | GROK_HOME hooks | unified CLI |
| agy | SessionStart + injectSteps | `mcp_config.json` | EPERM sandbox; headless vs TUI (`--prompt`) |
| cursor | — | file-store isolation | no fuse hooks in hook.mjs |
| opencode | plugin | `plugins/hungry-agents.mjs` | local HTTP health |

Terminal backends:

| Backend | Smoke |
|---------|--------|
| hooks_only | IPC + agents DB (always) |
| rex | `rex ls` / resolve; live-spawn needs Rex |
| internal | availability only; spawn manual |