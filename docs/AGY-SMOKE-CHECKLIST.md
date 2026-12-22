# agy + Rex smoke checklist (manual / agent iteration)

CI runs `test/spawn-rex-orchestration-integration.test.ts` for Rex JSON parsing, shim depth, hook drain, and agy `additionalContext`. It does **not** drive a live agy sandbox or TUI.

Use this checklist after `npm run install-global && hungry-agents install` when validating end-to-end behavior:

1. **Skill** — `ls ~/.agents/skills/hungry-agents` → symlink to package `skills/hungry-agents` (Orca `orchestration/` may coexist as a separate directory).
2. **Hooks / MCP** — Start `agy` via `agy` shim; check profile `gemini/config/hooks.json` (`hungry-agents-fuse`) and `mcp_config.json` (`hungry-agents` server).
3. **SessionStart** — New session shows `[hungry-agents] Quota-managed session active` in context.
4. **Unsandboxed spawn** — From a shell **outside** agy’s command sandbox:  
   `hungry-agents spawn --tier medium --detach --terminal-backend rex`  
   (with `HUNGRY_AGENTS_LEASE_ID` set on parent).
5. **Headless vs TUI** — `--prompt "…"` → Rex block stdout only; omit `--prompt` for interactive agy child.
6. **Child result** — Child runs `agents post --kind result …`; parent’s next tool use shows `[hungry-agents overseer]`.
7. **EPERM** — If spawn fails on `config.toml` or Rex, widen sandbox or run spawn unsandboxed (see skill `hungry-agents`).

Future: optional `npm run test:smoke-agy` script that runs steps 4–6 when `AGY_SMOKE=1` and Rex are available.