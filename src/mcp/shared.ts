/**
 * MCP servers added once with `hungry-agents mcp add` and handed to every
 * harness at launch. Each harness takes them differently: claude a launch flag,
 * opencode an env var, grok and agy only their own config files.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HungryPaths } from "../paths.js";

export interface SharedMcpServer {
  url?: string;
  transport?: "http" | "sse";
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

export type SharedMcpServers = Record<string, SharedMcpServer>;

export function sharedMcpPath(paths: HungryPaths): string {
  return join(paths.configDir, "mcp.json");
}

/** Headers and env often hold tokens, so these files are readable by the owner only. */
function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
  if (process.platform !== "win32") chmodSync(file, 0o600);
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`${file} is not valid JSON. Fix or delete it, then retry.`);
  }
}

export function loadSharedMcp(paths: HungryPaths): SharedMcpServers {
  return (readJson(sharedMcpPath(paths)).mcpServers ?? {}) as SharedMcpServers;
}

/** Servers for one launch: the shared ones, plus the probe a smoke run adds. */
export function launchMcp(paths: HungryPaths, env: NodeJS.ProcessEnv = process.env): SharedMcpServers {
  const extra = env[MCP_EXTRA_ENV];
  return {
    ...loadSharedMcp(paths),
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

export const GROK_BEGIN = "# >>> hungry-agents mcp (generated; edit with `hungry-agents mcp`) >>>";
export const GROK_END = "# <<< hungry-agents mcp <<<";

const tomlString = (v: string): string => JSON.stringify(v);
const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));

/** Rewrites our block in `$GROK_HOME/config.toml`; a server defined outside it wins. */
export function syncGrokMcp(servers: SharedMcpServers, grokHome: string): void {
  const file = join(grokHome, "config.toml");
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const start = before.indexOf(GROK_BEGIN);
  const end = before.indexOf(GROK_END);
  const own =
    start === -1 || end === -1
      ? before
      : before.slice(0, start) + before.slice(end + GROK_END.length).replace(/^\n/, "");

  const tables: string[] = [];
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
  }

  const block = tables.length ? `${GROK_BEGIN}\n${tables.join("\n\n")}\n${GROK_END}\n` : "";
  const after = own && block && !own.endsWith("\n") ? `${own}\n${block}` : own + block;
  if (after !== before) writePrivate(file, after);
}

/**
 * agy has one config per user, so remember which entries are ours: a removed
 * server must disappear, and one the user added to agy directly must survive.
 */
export function syncAgyMcp(servers: SharedMcpServers, mcpFile: string, managedFile: string): void {
  const managed = (readJson(managedFile)[mcpFile] ?? []) as string[];
  if (managed.length === 0 && Object.keys(servers).length === 0) return;
  let root: Record<string, unknown>;
  try {
    root = readJson(mcpFile);
  } catch {
    return;
  }
  const current = { ...(root.mcpServers as Record<string, unknown> | undefined) };
  for (const name of managed) delete current[name];
  const added = mapServers(servers, (s) =>
    s.url
      ? { serverUrl: s.url, headers: s.headers }
      : { command: s.command, args: s.args ?? [], env: s.env },
  );
  const ours = Object.keys(added).filter((name) => !(name in current));
  for (const name of ours) current[name] = added[name];
  writePrivate(mcpFile, JSON.stringify({ ...root, mcpServers: current }, null, 2) + "\n");
  writePrivate(managedFile, JSON.stringify({ ...readJson(managedFile), [mcpFile]: ours }, null, 2) + "\n");
}
