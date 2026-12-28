import { homedir } from "node:os";
import type { SessionNode } from "../orchestration/session-list.js";
import { createStyler, renderCalloutLine, renderCommandHeader, type Styler } from "./terminal.js";

function age(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function badge(node: SessionNode, s: Styler): [string, string] {
  if (!node.running) return [s.dim("○"), s.dim("DONE    ")];
  return node.has_result
    ? [s.brightYellow("◐"), s.boldBrightYellow("REPORTED")]
    : [s.brightGreen("●"), s.boldBrightGreen("RUNNING ")];
}

export function formatSessionTree(
  roots: SessionNode[],
  opts: {
    showDone?: boolean;
    now?: number;
    color?: boolean;
    columns?: number;
  } = {},
): string {
  const now = opts.now ?? Date.now();
  const s = createStyler(opts.color ?? false);
  const columns = Math.max(60, Math.min(opts.columns ?? 100, 108));
  let running = 0;
  let finished = 0;
  let hidden = 0;
  const tally = (node: SessionNode): void => {
    if (node.running) running++;
    else finished++;
    node.children.forEach(tally);
  };
  roots.forEach(tally);
  const count = (node: SessionNode): number =>
    1 + node.children.reduce((sum, child) => sum + count(child), 0);
  const visible = (node: SessionNode): boolean =>
    Boolean(opts.showDone) || node.running || node.children.some(visible);

  const body: string[] = [];
  const walk = (node: SessionNode, depth: number): void => {
    if (!visible(node)) {
      hidden += count(node);
      return;
    }
    if (depth === 0) body.push("");
    const indent = depth ? `${"  ".repeat(depth - 1)}${s.dim("↳")} ` : "";
    const pad = "  ".repeat(depth);
    const [icon, label] = badge(node, s);
    const account = node.account_id.padEnd(16);
    const room = Math.max(
      20,
      columns - (pad.length + 22 + account.length + 4),
    );
    let title = node.title ?? `(untitled ${node.cli} session)`;
    if (title.length > room) title = `${title.slice(0, room - 1)}…`;
    body.push(
      `${indent}${icon} ${s.boldCyan(node.lease_id.slice(0, 8))}  ${label}  ` +
        `${account}  ${node.running ? s.bold(title) : s.dim(title)}` +
        (node.is_current ? `  ${s.magenta("← you")}` : ""),
    );
    const meta = [
      node.where ? s.cyan(node.where) : null,
      s.dim(node.directory.replace(homedir(), "~")),
      s.dim(`started ${age(now - node.started_at_ms)} ago`),
      node.unread ? s.brightYellow(`${node.unread} unread`) : null,
    ].filter(Boolean);
    body.push(`${pad}    ${meta.join(s.dim(" · "))}`);
    if (node.warning) {
      body.push(renderCalloutLine(node.warning, "warn", s, `${pad}    `));
    }
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);

  const lines = renderCommandHeader({
    command: "agents status",
    summaryParts: [
      running ? s.boldBrightGreen(`${running} running`) : s.dim("0 running"),
      s.dim(`${finished} finished`),
    ],
    ruleWidth: Math.min(columns, 92),
    styler: s,
  });
  lines.push(...(body.length ? body : ["", "No running sessions."]));
  if (hidden > 0) {
    lines.push("", s.dim(`${hidden} finished hidden (--done shows them).`));
  }
  return lines.join("\n") + "\n";
}
