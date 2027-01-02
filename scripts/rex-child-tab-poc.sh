#!/usr/bin/env bash
# Demo: topical Rex tab + ~12% context strip with clickable OSC 8 links.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
npm run build -q

REX_SESSION=()
if [[ -n "${HUNGRY_AGENTS_REX_SESSION:-}" ]]; then
  REX_SESSION=(-s "$HUNGRY_AGENTS_REX_SESSION")
fi

CTX_JSON="/tmp/ha-rex-ctx-$$.json"
node --input-type=module -e "
import { writeFileSync } from 'node:fs';
import { fileUrl } from "./dist/rex-context-pane.mjs";
const repo = process.argv[1];
writeFileSync(process.argv[2], JSON.stringify({
  ticket_id: 'HERALD-91',
  ticket_url: 'https://github.com/mikejihbe/hungry-agents/pull/107',
  summary: 'Task: Rex child tabs use spawn prompts; refs below are clickable in Rex.',
  links: [
    { label: 'TERMINAL-BACKENDS.md', href: fileUrl(repo + '/docs/TERMINAL-BACKENDS.md') },
    { label: 'REX-CHILD-CONTEXT-PANE.md', href: fileUrl(repo + '/docs/REX-CHILD-CONTEXT-PANE.md') },
    { label: 'rex-context-pane.ts', href: fileUrl(repo + '/src/orchestration/terminal-backends/rex-context-pane.ts') },
  ],
}, null, 2));
" "$ROOT" "$CTX_JSON"

AGENT="/tmp/ha-rex-agent-$$.sh"
cat >"$AGENT" <<'SH'
#!/bin/bash
printf '\n\033[1;36m  Agent pane (~88%%)\033[0m — activate links in the strip above (OSC 8).\n\n'
exec bash --noprofile --norc -i
SH
chmod +x "$AGENT"

OUT="$(rex run --json --keep-open --focus=true "${REX_SESSION[@]}" --shell=none -c "$ROOT" --label poc-herald-91 -- "$AGENT")"
read_block() { echo "$OUT" | node -e "let j='';process.stdin.on('data',d=>j+=d);process.stdin.on('end',()=>{const o=JSON.parse(j);console.log(o.block_ids[0]);});"; }
read_win() { echo "$OUT" | node -e "let j='';process.stdin.on('data',d=>j+=d);process.stdin.on('end',()=>{const o=JSON.parse(j);console.log(o.window_id);});"; }
BLOCK="$(read_block)"
WIN="$(read_win)"

TOPIC="Review Rex tab titles for nested spawns"
TITLE="$(printf '\u2800\u2800↳ %s' "$TOPIC")"
rex window rename "${REX_SESSION[@]}" "$WIN" "$TITLE"

if [[ -n "${REX_BLOCK:-}" ]]; then
  PARENT_WIN="$(rex window ls "${REX_SESSION[@]}" --json --autostart=false | node -e "
    let j='';process.stdin.on('data',d=>j+=d);process.stdin.on('end',()=>{
      const id='$REX_BLOCK';
      for (const w of JSON.parse(j).windows||[]) for (const l of w.layers||[]) for (const b of l.blocks||[])
        if (b.block_id===id) process.stdout.write(w.window_id);
    });")"
  [[ -n "$PARENT_WIN" ]] && rex window move "${REX_SESSION[@]}" "$WIN" --after "$PARENT_WIN"
fi

rex split --json --split=above --ratio=12 --focus=false --keep-open "${REX_SESSION[@]}" -b "$BLOCK" -- \
  node "$ROOT/scripts/rex-context-pane-viewer.mjs" "$CTX_JSON"

rex window focus "${REX_SESSION[@]}" "$WIN" >/dev/null
echo "POC ready on $WIN — click HERALD-91 / doc names in the top strip."