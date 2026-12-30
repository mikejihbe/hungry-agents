/**
 * The shared server list and who sees what. A server's work/personal tags live in
 * its key (`linear@work`), so each scope can hold its own server of one name.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadConfig } from "../config/schema.js";
import type { HungryPaths } from "../paths.js";
import { underLock } from "../state/file-lock.js";
import { resolveProjectScope } from "../project/resolve.js";
import { normalizeTagArray } from "../project/scope.js";
import { currentRunner, resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import { SharedOAuth } from "./oauth.js";
import {
  loadSharedMcp,
  readServers,
  saveSharedMcp,
  type SharedMcpServer,
  type SharedMcpServers,
  sharedMcpPath,
} from "./shared.js";

export const MCP_EXTRA_ENV = "HUNGRY_AGENTS_MCP_EXTRA";

export interface SharedEntry {
  key: string;
  name: string;
  tags: string[];
  server: SharedMcpServer;
}

export function sharedEntries(servers: SharedMcpServers): SharedEntry[] {
  return Object.entries(servers).map(([key, server]) => {
    const [name, tags] = key.split("@");
    return { key, name: name!, tags: normalizeTagArray(tags?.split(",")), server };
  });
}

/** What one account gets: untagged servers, overridden by ones carrying its tags. */
export function serversFor(servers: SharedMcpServers, accountTags: string[] = []): SharedMcpServers {
  const mine = new Set(normalizeTagArray(accountTags));
  const entries = sharedEntries(servers).filter((e) => !e.tags.length || e.tags.some((t) => mine.has(t)));
  entries.sort((a, b) => a.tags.length - b.tags.length);
  return Object.fromEntries(entries.map((e) => [e.name, e.server]));
}

export const scopeLabel = (tags: string[]): string =>
  tags.length ? `all ${tags.join(" and ")} agents` : "all agents";

/** Work and personal sign-ins are kept apart. */
export const authDirFor = (paths: HungryPaths, tags: string[]): string =>
  join(paths.stateDir, "mcp-auth", tags.join("+"));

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
    ...(extra ? readServers(extra) : {}),
  };
}

/**
 * A new server's tags: the adding account's inside a session, else the project's.
 * A tag no account carries would hide the server from everyone, so it is dropped.
 */
export function defaultTags(paths: HungryPaths, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] {
  const config = loadConfig(paths);
  const account = config.accounts.find((a) => a.id === env["HUNGRY_AGENTS_ACCOUNT_ID"]);
  if (account) return normalizeTagArray(account.tags).sort();
  const used = new Set(config.accounts.flatMap((a) => normalizeTagArray(a.tags)));
  return resolveProjectScope(cwd, config).tags.filter((t) => used.has(t)).sort();
}

/** `oauth` when the server turns away an anonymous caller, `none` when it answers one. */
async function detectAuth(url: string): Promise<"oauth" | "none" | undefined> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "hungry-agents", version: "1" } },
      }),
      signal: AbortSignal.timeout(2_500),
    });
    await res.body?.cancel();
    return res.status === 401 ? "oauth" : res.ok ? "none" : undefined;
  } catch {
    return undefined;
  }
}

const proxyScript = (): string => join(resolveDistBundlePaths().mcpMjs, "..", "mcp-proxy.mjs");

/** Opens the browser from a process of its own, so no caller waits on a person. */
export function startSignIn(url: string, authDir: string): boolean {
  if (process.env["HUNGRY_AGENTS_MCP_NO_BROWSER"]) return false;
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const pending = join(authDir, `${createHash("sha256").update(url).digest("hex").slice(0, 24)}.pending`);
  try {
    // Several proxies notice at once; one browser tab is enough.
    if (Date.now() - statSync(pending).mtimeMs < 10 * 60_000) return false;
  } catch {
    // none in progress
  }
  writeFileSync(pending, "");
  spawn(process.execPath, [proxyScript(), "login", url], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, HUNGRY_AGENTS_MCP_AUTH_DIR: authDir },
  }).unref();
  return true;
}

export interface AddRequest {
  name: string;
  server: SharedMcpServer;
  tags: string[];
  force?: boolean;
}

/** Saves a server and starts its sign-in; returns what to tell the person. */
export async function addSharedServer(paths: HungryPaths, request: AddRequest): Promise<string> {
  const { name, tags, force } = request;
  const key = tags.length ? `${name}@${tags.join(",")}` : name;
  const server = { ...request.server };
  if (server.url && !server.headers) {
    const auth = await detectAuth(server.url);
    if (auth) server.auth = auth;
  }
  const same = underLock(sharedMcpPath(paths), () => {
    const servers = loadSharedMcp(paths);
    const existing = servers[key];
    if (existing && isDeepStrictEqual({ ...existing, auth: undefined }, { ...server, auth: undefined })) return true;
    if (existing && !force) {
      throw new Error(
        `"${name}" already exists for ${scopeLabel(tags)} (${existing.url ?? existing.command}). To replace it: hungry-agents mcp add ${name} ... --force`,
      );
    }
    saveSharedMcp(paths, { ...servers, [key]: server });
    return false;
  });
  const parts = [same ? `unchanged: ${name} is already added for ${scopeLabel(tags)}.` : `Added ${name} for ${scopeLabel(tags)}.`];
  if (server.auth === "oauth" && server.url) {
    const authDir = authDirFor(paths, tags);
    if (!new SharedOAuth(server.url, authDir).tokens()) {
      parts.push(
        startSignIn(server.url, authDir)
          ? "A browser window is opening: approve the sign-in once."
          : `Sign in with: hungry-agents mcp login ${name}`,
      );
    }
  }
  if (!same) parts.push("Sessions already running load it after a restart.");
  return parts.join(" ");
}
