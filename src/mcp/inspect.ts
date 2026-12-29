/**
 * Reads what each account's harness is configured with, to show where a shared
 * server is hidden, hides something, or never arrives. Files only: nothing here
 * starts or connects to a server.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { type HungryPaths } from "../paths.js";
import { resolveAgyMcpConfigPath } from "../launch/agy-hooks.js";
import { claudeConfigDir, codexHome, grokEnv, opencodeConfigDir } from "../harness/account-home.js";
import type { AccountSpec, HarnessId } from "../types.js";
import { serversFor, sharedEntries } from "./registry.js";
import { agyManagedPath, loadSharedMcp, withoutGrokMcp } from "./shared.js";

interface NativeServer {
  name: string;
  url?: string | undefined;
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

interface Where {
  account: AccountSpec;
  paths: HungryPaths;
  cwd: string;
  home: string;
}

/** Where each harness keeps the servers it was given directly. */
const NATIVE_SERVERS: Partial<Record<HarnessId, (where: Where) => NativeServer[]>> = {
  claude({ account, cwd }) {
    const file = join(claudeConfigDir(account), ".claude.json");
    const project = join(cwd, ".mcp.json");
    const root = read(file);
    const local = (root["projects"] as Record<string, { mcpServers?: unknown }> | undefined)?.[cwd];
    return [
      ...list(root["mcpServers"], file),
      ...list(local?.mcpServers, `${file} (this folder)`),
      ...list(read(project)["mcpServers"], project),
    ];
  },
  grok({ account, cwd, home }) {
    const file = join(grokEnv(account).GROK_HOME, "config.toml");
    const project = join(cwd, ".mcp.json");
    const tables = read(file, (text) => parseToml(withoutGrokMcp(text, dirname(file))))["mcp_servers"];
    // Grok also reads Claude's and the project's files.
    const claude = join(home, ".claude.json");
    return [
      ...list(tables, file),
      ...list(read(claude)["mcpServers"], claude),
      ...list(read(project)["mcpServers"], project),
    ];
  },
  codex({ account }) {
    const file = join(codexHome(account), "config.toml");
    return list(read(file, parseToml)["mcp_servers"], file);
  },
  agy({ account, paths, home }) {
    const file = resolveAgyMcpConfigPath({ HOME: account.env["HOME"] ?? home });
    const ours = new Set((read(agyManagedPath(paths))[file] as string[] | undefined) ?? []);
    return list(read(file)["mcpServers"], file).filter((s) => !ours.has(s.name) && s.name !== "hungry-agents");
  },
  opencode({ account }) {
    const file = join(opencodeConfigDir(account), "opencode.json");
    const mcp = read(file)["mcp"] as { servers?: unknown } | undefined;
    return list(mcp?.servers, file);
  },
};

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
      const native = (NATIVE_SERVERS[account.cli]?.({ account: account, paths, cwd, home }) ?? []);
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
  for (const server of list(read(userFile)["mcpServers"], userFile)) {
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
