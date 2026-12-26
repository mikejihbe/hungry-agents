/**
 * Reads what each account's harness is configured with, to show where a shared
 * server is hidden, hides something, or never arrives. Files only: nothing here
 * starts or connects to a server.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { HungryPaths, toSafeFileSlug } from "../paths.js";
import { resolveAgyMcpConfigPath } from "../shims/agy-hooks.js";
import type { AccountSpec, HarnessId } from "../types.js";
import { serversFor, sharedEntries } from "./registry.js";
import { agyManagedPath, GROK_BEGIN, GROK_END, loadSharedMcp } from "./shared.js";

export interface NativeServer {
  name: string;
  url?: string;
  source: string;
}

export type SharedState =
  /** The session gets the shared server. */
  | "shared"
  /** The harness's own server of this name wins, so ours is ignored. */
  | "shadowed"
  /** Ours wins, hiding the harness's own server of this name. */
  | "overrides"
  /** The same URL is also configured under another name. */
  | "duplicate"
  | "unsupported";

export interface AccountMcpStatus {
  account: string;
  cli: HarnessId;
  shared: { name: string; state: SharedState; other?: NativeServer }[];
  own: NativeServer[];
}

type Entries = Record<string, { url?: string; serverUrl?: string }> | undefined;

function read(file: string, parse: (text: string) => unknown = JSON.parse): Record<string, unknown> {
  try {
    return existsSync(file) ? (parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function list(entries: unknown, source: string): NativeServer[] {
  return Object.entries((entries as Entries) ?? {}).map(([name, s]) => ({
    name,
    url: s?.url ?? s?.serverUrl,
    source,
  }));
}

export function nativeServers(
  account: AccountSpec,
  paths: HungryPaths,
  cwd: string,
  home: string = homedir(),
): NativeServer[] {
  const profile = account.profile_dir ?? join(paths.profilesDir, toSafeFileSlug(account.id));
  const project = join(cwd, ".mcp.json");
  if (account.cli === "claude") {
    const file = join(account.env.CLAUDE_CONFIG_DIR ?? profile, ".claude.json");
    const root = read(file);
    const local = (root.projects as Record<string, { mcpServers?: unknown }> | undefined)?.[cwd];
    return [
      ...list(root.mcpServers, file),
      ...list(local?.mcpServers, `${file} (this folder)`),
      ...list(read(project).mcpServers, project),
    ];
  }
  if (account.cli === "grok") {
    const file = join(account.env.GROK_HOME ?? join(profile, "grok"), "config.toml");
    let text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const start = text.indexOf(GROK_BEGIN);
    const end = text.indexOf(GROK_END);
    if (start !== -1 && end !== -1) text = text.slice(0, start) + text.slice(end + GROK_END.length);
    let tables: unknown;
    try {
      tables = parseToml(text).mcp_servers;
    } catch {
      tables = undefined;
    }
    // Grok also reads Claude's and the project's files.
    const claude = join(home, ".claude.json");
    return [
      ...list(tables, file),
      ...list(read(claude).mcpServers, claude),
      ...list(read(project).mcpServers, project),
    ];
  }
  if (account.cli === "agy") {
    const file = resolveAgyMcpConfigPath({ HOME: account.env.HOME ?? home });
    const ours = new Set((read(agyManagedPath(paths))[file] as string[] | undefined) ?? []);
    return list(read(file).mcpServers, file).filter((s) => !ours.has(s.name) && s.name !== "hungry-agents");
  }
  if (account.cli === "opencode") {
    const file = join(account.env.OPENCODE_CONFIG_DIR ?? profile, "opencode.json");
    const mcp = read(file).mcp as { servers?: unknown } | undefined;
    return list(mcp?.servers, file);
  }
  return [];
}

export function mcpStatus(
  accounts: AccountSpec[],
  paths: HungryPaths,
  cwd: string = process.cwd(),
  home: string = homedir(),
): AccountMcpStatus[] {
  const shared = loadSharedMcp(paths);
  return accounts
    .filter((a) => a.enabled)
    .map((account) => {
      const native = nativeServers(account, paths, cwd, home);
      return {
        account: account.id,
        cli: account.cli,
        shared: Object.entries(serversFor(shared, account.tags)).map(([name, server]) => {
          if (account.cli === "cursor") return { name, state: "unsupported" as const };
          const same = native.find((n) => n.name === name);
          if (same) {
            // agy sets aside its own entry for the same URL, so ours still gets through.
            const wins = account.cli === "grok" || (account.cli === "agy" && same.url !== server.url);
            return { name, state: wins ? ("shadowed" as const) : ("overrides" as const), other: same };
          }
          const twin = server.url ? native.find((n) => n.url === server.url) : undefined;
          return twin ? { name, state: "duplicate" as const, other: twin } : { name, state: "shared" as const };
        }),
        own: native.filter((n) => !(n.name in serversFor(shared, account.tags))),
      };
    });
}

/** One line per thing worth a person's attention, grouped across accounts. */
export function mcpWarnings(
  accounts: AccountSpec[],
  paths: HungryPaths,
  cwd: string = process.cwd(),
  home: string = homedir(),
): string[] {
  const status = mcpStatus(accounts, paths, cwd, home);
  const grouped = new Map<string, string[]>();
  const add = (text: string, account: string): void => {
    grouped.set(text, [...(grouped.get(text) ?? []), account]);
  };
  for (const row of status) {
    for (const s of row.shared) {
      if (s.state === "shadowed") add(`"${s.name}" in ${s.other!.source} hides the shared server`, row.account);
      if (s.state === "overrides") add(`shared "${s.name}" hides the one in ${s.other!.source}`, row.account);
      if (s.state === "duplicate") add(`shared "${s.name}" is also "${s.other!.name}" in ${s.other!.source}`, row.account);
    }
  }
  const out = [...grouped].map(([text, ids]) => `${text} (${ids.join(", ")})`);

  // Where a plain `claude mcp add` lands, which no managed Claude account reads.
  const userFile = join(home, ".claude.json");
  const shared = loadSharedMcp(paths);
  const claude = status.filter((r) => r.cli === "claude");
  for (const server of list(read(userFile).mcpServers, userFile)) {
    if (sharedEntries(shared).some((e) => e.name === server.name)) continue;
    const missing = claude.filter((r) => !r.own.some((o) => o.name === server.name)).map((r) => r.account);
    if (missing.length) {
      out.push(
        `"${server.name}" is only in ${userFile}, so ${missing.join(", ")} can't see it; ` +
          `share it with: hungry-agents mcp add ${server.name} ${server.url ? `--url ${server.url}` : "-- <command>"}`,
      );
    }
  }
  return out;
}
