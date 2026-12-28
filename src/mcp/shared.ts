/**
 * MCP servers added once with `hungry-agents mcp add` and handed to every
 * harness at launch. Each harness takes them differently: claude a launch flag,
 * opencode an env var, grok and agy only their own config files.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "smol-toml";
import type { HungryPaths } from "../paths.js";
import { currentRunner } from "../launch/harness-artifacts.js";
import { authDirFor, serversFor, sharedEntries } from "./registry.js";

export interface SharedMcpServer {
  url?: string;
  transport?: "http" | "sse";
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Remote servers only: whether a sign-in is needed. Unknown until added. */
  auth?: "oauth" | "none";
}

export type SharedMcpServers = Record<string, SharedMcpServer>;

export function sharedMcpPath(paths: HungryPaths): string {
  return join(paths.configDir, "mcp.json");
}

/** Headers and env often hold tokens, so these files are readable by the owner only. */
export function writePrivate(path: string, text: string): void {
  // Renaming onto a symlink would replace the link, not the file the user keeps behind it.
  const file = existsSync(path) ? realpathSync(path) : path;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

/** A JSON file we add to: empty when missing or blank, an error when we would lose what is in it. */
export function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8").trim() || "{}") as Record<string, unknown>;
  } catch {
    throw new Error(`${file} is not valid JSON. Fix or delete it, then retry.`);
  }
}

export function loadSharedMcp(paths: HungryPaths): SharedMcpServers {
  return (readJson(sharedMcpPath(paths)).mcpServers ?? {}) as SharedMcpServers;
}

/** Servers for one launch: the shared ones, plus the probe a smoke run adds. */
export function launchMcp(
  paths: HungryPaths,
  env: NodeJS.ProcessEnv = process.env,
  accountTags: string[] = [],
): SharedMcpServers {
  const extra = env[MCP_EXTRA_ENV];
  const shared = loadSharedMcp(paths);
  const mine = serversFor(shared, accountTags);
  const scopes = new Map(sharedEntries(shared).map((e) => [e.server, e.tags]));
  const runner = currentRunner(paths.dataDir);
  return {
    ...Object.fromEntries(
      Object.entries(mine).map(([name, s]) => {
        // Remote servers go through our proxy, so one sign-in serves every agent.
        if (!s.url || s.headers || s.transport === "sse" || s.auth === "none") return [name, s];
        return [
          name,
          {
            command: process.execPath,
            args: [runner.file, "mcp-proxy", "serve", s.url],
            env: { HUNGRY_AGENTS_MCP_AUTH_DIR: authDirFor(paths, scopes.get(s) ?? []) },
          } satisfies SharedMcpServer,
        ];
      }),
    ),
    ...(extra ? ((readJson(extra).mcpServers ?? {}) as SharedMcpServers) : {}),
  };
}

export const MCP_EXTRA_ENV = "HUNGRY_AGENTS_MCP_EXTRA";

export const agyManagedPath = (paths: HungryPaths): string =>
  join(paths.stateDir, "agy-shared-mcp.json");

export function saveSharedMcp(paths: HungryPaths, servers: SharedMcpServers): void {
  writePrivate(sharedMcpPath(paths), JSON.stringify({ mcpServers: servers }, null, 2) + "\n");
}

function mapServers(
  servers: SharedMcpServers,
  render: (server: SharedMcpServer) => unknown,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(servers).map(([name, s]) => [name, render(s)]));
}

/** Returns the file to pass to `claude --mcp-config`, or null with nothing to add. */
export function writeClaudeMcpConfig(servers: SharedMcpServers, profileDir: string): string | null {
  const file = join(profileDir, "hungry-mcp.json");
  if (Object.keys(servers).length === 0) {
    rmSync(file, { force: true });
    return null;
  }
  const mcpServers = mapServers(servers, (s) =>
    s.url
      ? { type: s.transport ?? "http", url: s.url, headers: s.headers }
      : { type: "stdio", command: s.command, args: s.args ?? [], env: s.env },
  );
  writePrivate(file, JSON.stringify({ mcpServers }, null, 2) + "\n");
  return file;
}

/** Adds the servers to any inline config OpenCode was already given. */
export function openCodeConfigContent(
  servers: SharedMcpServers,
  existing: string | undefined,
): string | undefined {
  if (Object.keys(servers).length === 0) return existing;
  let config: Record<string, unknown> = {};
  if (existing?.trim()) {
    try {
      config = JSON.parse(existing) as Record<string, unknown>;
    } catch {
      return existing;
    }
  }
  const mcp = (config.mcp ?? {}) as { servers?: Record<string, unknown> };
  const added = mapServers(servers, (s) =>
    s.url
      ? { type: "remote", url: s.url, headers: s.headers }
      : { type: "local", command: [s.command, ...(s.args ?? [])], environment: s.env },
  );
  return JSON.stringify({ ...config, mcp: { ...mcp, servers: { ...mcp.servers, ...added } } });
}

const GROK_BEGIN = "# >>> hungry-agents mcp (generated; edit with `hungry-agents mcp`) >>>";
const GROK_END = "# <<< hungry-agents mcp <<<";

const tomlString = (v: string): string => JSON.stringify(v);
const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));

/** The names we last wrote: Grok drops every comment when it saves, and the markers with them. */
const grokRecord = (grokHome: string): string => join(grokHome, ".hungry-agents-mcp.json");

/** Grok's config without the servers we wrote. */
export function withoutGrokMcp(toml: string, grokHome: string): string {
  const start = toml.indexOf(GROK_BEGIN);
  const end = toml.indexOf(GROK_END);
  const rest =
    start === -1 || end === -1 ? toml : toml.slice(0, start) + toml.slice(end + GROK_END.length).replace(/^\n/, "");
  let config: { mcp_servers?: Record<string, { env?: Record<string, unknown> }> };
  try {
    config = parse(rest);
  } catch {
    return rest;
  }
  const record = grokRecord(grokHome);
  const written = new Set(existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as string[]) : []);
  // Only we set the sign-in folder, which finds entries stranded before there was a record.
  const ours = Object.entries(config.mcp_servers ?? {}).filter(
    ([name, s]) => written.has(name) || s.env?.HUNGRY_AGENTS_MCP_AUTH_DIR,
  );
  if (ours.length === 0) return rest;
  for (const [name] of ours) delete config.mcp_servers![name];
  if (Object.keys(config.mcp_servers!).length === 0) delete config.mcp_servers;
  return stringify(config);
}

/** Rewrites our servers in `$GROK_HOME/config.toml`; one the user defined wins. */
export function syncGrokMcp(servers: SharedMcpServers, grokHome: string): void {
  const file = join(grokHome, "config.toml");
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const own = withoutGrokMcp(before, grokHome);

  const tables: string[] = [];
  const written: string[] = [];
  for (const [name, s] of Object.entries(servers)) {
    const key = tomlKey(name);
    // TOML rejects a table defined twice, so leave the user's definition alone.
    if (own.includes(`[mcp_servers.${key}]`)) continue;
    const lines = [`[mcp_servers.${key}]`];
    if (s.url) {
      lines.push(`url = ${tomlString(s.url)}`);
      if (s.transport === "sse") lines.push(`type = "sse"`);
    } else {
      lines.push(`command = ${tomlString(s.command ?? "")}`);
      lines.push(`args = [${(s.args ?? []).map(tomlString).join(", ")}]`);
    }
    lines.push("enabled = true");
    for (const [table, values] of [["headers", s.headers], ["env", s.env]] as const) {
      if (!values) continue;
      lines.push("", `[mcp_servers.${key}.${table}]`);
      for (const [k, v] of Object.entries(values)) lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
    }
    tables.push(lines.join("\n"));
    written.push(name);
  }

  const block = tables.length ? `${GROK_BEGIN}\n${tables.join("\n\n")}\n${GROK_END}\n` : "";
  const after = own && block && !own.endsWith("\n") ? `${own}\n${block}` : own + block;
  if (after !== before) writePrivate(file, after);
  if (written.length) writePrivate(grokRecord(grokHome), JSON.stringify(written));
  else rmSync(grokRecord(grokHome), { force: true });
}

/** The remote URL an entry reaches, whether directly or through our proxy. */
function reaches(entry: unknown): string | undefined {
  const e = entry as { serverUrl?: string; url?: string; args?: string[] } | undefined;
  return e?.serverUrl ?? e?.url ?? e?.args?.[(e.args.indexOf("serve") + 1) || e.args.length];
}

/**
 * agy has one config per user, so remember which entries are ours: a removed
 * server must disappear, and one the user added to agy directly must survive.
 * Their entry for the same URL is set aside, or it would hide the shared sign-in.
 */
export function syncAgyMcp(servers: SharedMcpServers, mcpFile: string, managedFile: string): void {
  const state = readJson(managedFile);
  const originalsKey = `original:${mcpFile}`;
  const managed = (state[mcpFile] ?? []) as string[];
  const originals = (state[originalsKey] ?? {}) as Record<string, unknown>;
  if (managed.length === 0 && Object.keys(servers).length === 0) return;
  let root: Record<string, unknown>;
  try {
    root = readJson(mcpFile);
  } catch {
    return;
  }
  const current = { ...(root.mcpServers as Record<string, unknown> | undefined) };
  for (const name of managed) delete current[name];
  Object.assign(current, originals);
  const added = mapServers(servers, (s) =>
    s.url
      ? { serverUrl: s.url, headers: s.headers }
      : { command: s.command, args: s.args ?? [], env: s.env },
  );
  const aside: Record<string, unknown> = {};
  const ours: string[] = [];
  for (const [name, entry] of Object.entries(added)) {
    if (name in current) {
      if (!reaches(entry) || reaches(current[name]) !== reaches(entry)) continue;
      aside[name] = current[name];
    }
    current[name] = entry;
    ours.push(name);
  }
  writePrivate(mcpFile, JSON.stringify({ ...root, mcpServers: current }, null, 2) + "\n");
  writePrivate(managedFile, JSON.stringify({ ...state, [mcpFile]: ours, [originalsKey]: aside }, null, 2) + "\n");
}
