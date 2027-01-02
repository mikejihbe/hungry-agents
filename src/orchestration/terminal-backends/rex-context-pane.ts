import { readFileSync } from "node:fs";

/** Terminal hyperlink (OSC 8); Rex opens the URL when the user activates the link. */
export function terminalLink(url: string, text: string): string {
  const esc = "\u001b";
  return `${esc}]8;;${url}${esc}\\${text}${esc}]8;;${esc}\\`;
}

/** `file://` URL for an absolute path on this machine. */
export function fileUrl(absPath: string): string {
  const posix = absPath.replace(/\\/g, "/");
  const prefixed = posix.startsWith("/") ? posix : `/${posix}`;
  return `file://${encodeURI(prefixed).replace(/#/g, "%23")}`;
}

interface RexContextLink {
  label: string;
  href: string;
}

export interface RexSpawnContext {
  ticket_id?: string | undefined;
  ticket_url?: string | undefined;
  summary?: string | undefined;
  links?: RexContextLink[] | undefined;
}

const MAX_SUMMARY_CHARS = 76;

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const head = line.slice(0, max - 1);
  const cut = head.lastIndexOf(" ");
  return `${(cut > 24 ? head.slice(0, cut) : head)}…`;
}

/** Up to three tight lines for a short Rex strip (ticket, summary, refs). */
export function formatContextPane(ctx: RexSpawnContext): string[] {
  const lines: string[] = [];
  const ticket =
    ctx.ticket_url && ctx.ticket_id
      ? terminalLink(ctx.ticket_url, ctx.ticket_id)
      : (ctx.ticket_id?.trim() ?? null);
  if (ticket) lines.push(ticket);
  const summary = ctx.summary?.trim();
  if (summary) lines.push(oneLine(summary, MAX_SUMMARY_CHARS));
  const refs = ctx.links ?? [];
  if (refs.length) lines.push(`Refs: ${refs.map((r) => terminalLink(r.href, r.label)).join(" · ")}`);
  return lines;
}

/**
 * Yellow strip for a Rex context block: clear scrollback, paint from the top row,
 * and leave the cursor home so a tiny pane is not scrolled past the ticket line.
 */
export function renderContextPaneAnsi(ctx: RexSpawnContext): string {
  const esc = "\u001b";
  const body = formatContextPane(ctx).join("\n");
  return `${esc}[3J${esc}[2J${esc}[H${esc}[1;33m${body}${esc}[0m${esc}[H`;
}

/** Reads `context.json` and returns the ANSI strip for a Rex context block. */
export function renderContextPaneFile(file: string): string {
  const ctx = JSON.parse(readFileSync(file, "utf8")) as RexSpawnContext;
  return renderContextPaneAnsi(ctx);
}

/** Prints a context file to stdout; keeps the process alive for Rex unless `idle` is false. */
export function runContextPaneViewer(argv: string[], opts?: { idle?: boolean }): number {
  const file = argv[2];
  if (!file) {
    process.stderr.write("Usage: rex-context-pane-viewer <context.json>\n");
    return 2;
  }
  process.stdout.write(renderContextPaneFile(file));
  if (opts?.idle !== false) setInterval(() => {}, 1e9);
  return 0;
}