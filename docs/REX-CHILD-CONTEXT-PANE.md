# Rex child context pane (research)

**Status:** Not implemented. Describes options for a ~10% vertical band above each ticket-driven child tab with links and a short task summary.

## Goal

When a parent spawns a child from a Linear ticket (or similar), the Rex window should show at a glance:

- Linear issue link and identifier
- One-paragraph summary of what the child should do
- Pointers to related docs in the repo (when known)

The agent pane should keep ~90% of the height; the context band ~10%.

## Rex mechanics that exist today

| Mechanism | Notes |
|-----------|--------|
| `rex split --split=above --ratio=10` | Splits the anchor block; the **new** block gets `ratio` percent of the split. Split **above** with ratio 10 yields a ~10%-tall strip on top of the agent block. |
| `rex resize` | Exists; API surface is minimal in CLI help—may need `rex block call` or server API for precise ratios after spawn. |
| `rex run` | Creates a new window with one block (current HA child spawn path). |
| Block flavors (`rex block types`) | Terminal shell, filesystem, onboarding, tunnels—**no** native markdown/HTML viewer block in current Rex. |

Hungry Agents today uses `rex run --json` plus `rex window rename` and `rex window move --after` for nested leftnav titles (`src/orchestration/terminal-backends/rex.ts`).

## Implementation sketches

### A. Two-block layout after child spawn (recommended experiment)

1. Spawn the child with existing `rex run` (agent block).
2. On the child's `window_id`, run `rex split --split=above --ratio=10 --focus=false --keep-open -b <child-block> -- <summary-viewer>`.
3. Render summary with **`renderContextPaneAnsi`** (`src/orchestration/terminal-backends/rex-context-pane.ts`), which wraps each ref in an **OSC 8** hyperlink. Rex opens `https://`, `file://`, and other schemes on the Mac when the user activates the link (same mechanism as `rex open`).

   Demo: `bash scripts/rex-child-tab-poc.sh` (topical leftnav + ~12% context strip).

**Pros:** Works with shipped Rex; links to Linear, GitHub, and repo files are clickable without a custom block type.  
**Cons:** Still a terminal strip, not rich markdown layout.

The viewer clears scrollback, prints **at most three lines** (ticket, one-line summary, refs) with no blank spacer rows, and sends the cursor home so a ~12% pane stays pinned on the ticket line.

### B. Summary in the window title only (shipped in topical tab PR)

Derive the leftnav label from the spawn `--prompt` (`rexTabTopic`), not opaque ticket slugs (`herald-91`) or spawn sequence (`#167`). Good for navigation; does not show links or long text.

### C. Linear-aware spawn metadata (future)

Extend spawn (CLI + MCP `spawn_child`) with optional structured fields, for example:

```json
{
  "context": {
    "linear_issue": "HERALD-91",
    "url": "https://linear.app/…/issue/HERALD-91",
    "summary": "Fix Rex tab titles to use prompt topic.",
    "docs": ["docs/TERMINAL-BACKENDS.md"]
  }
}
```

HA would format this into the context pane file and set the Rex window title from `summary` (fallback: first line of `prompt`).

### D. Rex client / custom block

Longer term, a Superlogical viewer block (markdown or embedded browser) would avoid a shell `less` hack. Would require Rex extension work outside hungry-agents.

## Suggested rollout

1. **Done / in PR:** Topical window titles from prompt text.
2. **Spike:** After `spawnChildInRex`, optionally call `rex split` when `HUNGRY_AGENTS_REX_CONTEXT_PANE=1` and a context file is present.
3. **Product:** MCP/CLI `context` payload populated by the parent agent from Linear MCP (`SearchEntities` / `RetrieveEntities`) before `spawn_child`.
4. **Polish:** Resize persistence if the user adjusts the split; optional `cursor://` / `vscode://` link forms for IDE file open.

## Risks

- Splitting changes `ownWindow()` assumptions (single-block windows). HA today only renames windows with exactly one block; a two-block window would skip auto-rename unless updated to target the agent block only.
- Headless smoke tests use `fake-rex` and would need split/move verbs recorded in the fixture.
- Ticket ids in `--label` remain useful for harness session names; they should not override sidebar topic when `--prompt` is present (`rexWindowTopic`).