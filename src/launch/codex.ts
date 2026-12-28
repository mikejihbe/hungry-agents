/** What Codex CLI needs written into an account's `CODEX_HOME`, and its app-server. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "smol-toml";
import { PREAPPROVED_TOOLS } from "../mcp/preapproved.js";
import type { SharedMcpServer, SharedMcpServers } from "../mcp/shared.js";
import type { AccountSpec, EffortLevel } from "../types.js";
import {
  claudeFormatHooks,
  currentRunner,
  hookCommand,
  hungryMcpServer,
  readJsonObject,
  writeJsonFile,
} from "./harness-artifacts.js";
import { readJson } from "../mcp/shared.js";
import { readUserToml } from "./user-config.js";

/** The layer we add with `--profile`, so the user's `config.toml` is never rewritten. */
export const CODEX_PROFILE = "hungry-agents";

export const codexHome = (account: AccountSpec, profileDir: string): string =>
  account.env["CODEX_HOME"] ?? join(profileDir, "codex");

/** A Stop hook that waits for a child's result has to outlast the child. */
const STOP_TIMEOUT_SEC = 86_400;

interface HookGroup {
  hooks?: { command?: string }[];
}

type HookEvents = Record<string, HookGroup[]>;

interface HookState {
  trusted_hash?: string;
  enabled?: boolean;
}

/** The hooks a user set up, in `hooks.json` and inline in `config.toml`. */
function userHooks(source: string): HookEvents {
  const { state: _, ...inline } = (readUserToml(join(source, "config.toml"))["hooks"] ?? {}) as HookEvents;
  const events: HookEvents = { ...(readJsonObject(join(source, "hooks.json"))["hooks"] as HookEvents | undefined) };
  for (const [event, groups] of Object.entries(inline)) events[event] = [...(events[event] ?? []), ...groups];
  return events;
}

const OURS = /" hook --harness codex /;

/**
 * Writes `$CODEX_HOME/hooks.json`: what the account already holds, the user's
 * own hooks as they are now, then ours.
 */
export function ensureCodexHooks(home: string, dataDir: string, source: string | null): void {
  const runner = currentRunner(dataDir);
  const { PreToolUse, PostToolUse } = claudeFormatHooks(runner, "codex");
  const hook = (event: string, timeout?: number) => [{ hooks: [hookCommand(runner, "codex", event, timeout)] }];
  const ours: Record<string, HookGroup[]> = {
    PreToolUse,
    PostToolUse,
    SessionStart: hook("SessionStart"),
    Stop: hook("Stop", STOP_TIMEOUT_SEC),
    // Codex has no StopFailure; a failed model request is where quota errors show.
    PostModelRequest: hook("StopFailure"),
  };
  const file = join(home, "hooks.json");
  const record = join(home, ".hungry-agents-user-hooks.json");
  const root = readJson(file);
  const hooks = { ...(root["hooks"] as HookEvents | undefined) };
  const copied = (existsSync(record) ? readJsonObject(record) : {}) as HookEvents;
  const theirs = source && source !== home ? userHooks(source) : {};
  for (const event of new Set([...Object.keys(hooks), ...Object.keys(theirs), ...Object.keys(ours)])) {
    const kept = (hooks[event] ?? []).filter(
      (g) => !g.hooks?.some((h) => OURS.test(h.command ?? "")) && !copied[event]?.some((c) => isDeepStrictEqual(c, g)),
    );
    hooks[event] = [...kept, ...(theirs[event] ?? []), ...(ours[event] ?? [])];
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeJsonFile(file, { ...root, hooks });
  writeJsonFile(record, theirs);
}

/** Lets `hungry-agents` run without a prompt, and outside the sandbox that would block its state. */
export function ensureCodexRules(home: string): void {
  mkdirSync(join(home, "rules"), { recursive: true });
  writeFileSync(join(home, "rules", "hungry-agents.rules"), 'prefix_rule(pattern=["hungry-agents"], decision="allow")\n');
}

const codexServer = ({ url, headers, command, args, env }: SharedMcpServer) =>
  url ? { url, http_headers: headers } : { command, args: args ?? [], env };

/**
 * Writes our profile layer: the user's own `config.toml`, then the tier's
 * effort, our MCP server and the shared ones.
 */
export function writeCodexProfile(params: {
  home: string;
  dataDir: string;
  effort?: EffortLevel | undefined;
  sharedMcp: SharedMcpServers | null;
  /** Codex gives an MCP server only the variables named for it. */
  envNames: string[];
  trustDir?: string | undefined;
  userConfig?: Record<string, unknown>;
}): string {
  const { home, effort, trustDir } = params;
  // Hooks need trust of their own, and the sign-in store has to match what `login` used.
  const { hooks: _, profile: __, profiles: ___, cli_auth_credentials_store: ____, ...user } = params.userConfig ?? {};
  const own = hungryMcpServer(currentRunner(params.dataDir));
  const tools = Object.fromEntries(PREAPPROVED_TOOLS.map((tool) => [tool, { approval_mode: "approve" }]));
  const config = {
    ...user,
    ...(effort ? { model_reasoning_effort: effort } : {}),
    mcp_servers: {
      ...(user["mcp_servers"] as object | undefined),
      ...Object.fromEntries(Object.entries(params.sharedMcp ?? {}).map(([name, s]) => [name, codexServer(s)])),
      "hungry-agents": { ...own, env_vars: params.envNames, tools },
    },
    ...(trustDir
      ? { projects: { ...(user["projects"] as object | undefined), [trustDir]: { trust_level: "trusted" } } }
      : {}),
  };
  const file = join(home, `${CODEX_PROFILE}.config.toml`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // Headers and env often hold tokens.
  writeFileSync(file, stringify(config), { mode: 0o600 });
  return file;
}

type Call = <T>(method: string, params: unknown) => Promise<T>;

/** Runs a private `codex app-server` for as long as `use` needs it. */
export async function withCodexAppServer<T>(
  binary: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  use: (call: Call) => Promise<T>,
): Promise<T> {
  const child = spawn(binary, ["app-server"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map<number, { resolve: (value: never) => void; reject: (err: Error) => void }>();
  const failed = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`codex app-server timed out after ${timeoutMs}ms`)), timeoutMs);
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`codex app-server exited early with code ${code ?? "?"}`));
    });
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg: { id?: number; result?: never; error?: { message?: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return; // a log line
    }
    const request = waiting.get(msg.id ?? -1);
    if (msg.error) request?.reject(new Error(msg.error.message ?? "codex app-server error"));
    else request?.resolve(msg.result!);
  });
  let sent = 0;
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const call: Call = (method, params) =>
    new Promise((resolve, reject) => {
      waiting.set(++sent, { resolve, reject });
      send({ id: sent, method, params });
    });
  try {
    return await Promise.race([
      failed,
      (async () => {
        await call("initialize", { clientInfo: { name: "hungry-agents", version: "0.4.0" } });
        send({ method: "initialized" });
        return use(call);
      })(),
    ]);
  } finally {
    child.kill("SIGTERM");
  }
}

interface ListedHook {
  key: string;
  command?: string;
  source: string;
  currentHash: string;
  trustStatus: string;
}

/**
 * Codex skips a hook nobody has trusted. This trusts ours, and those the user
 * has trusted in their own config, so `--dangerously-bypass-hook-trust` is never
 * needed. The hash is of the hook itself, so it holds in another folder.
 */
export async function trustCodexHooks(binary: string, env: NodeJS.ProcessEnv): Promise<void> {
  const source = env["HUNGRY_AGENTS_USER_CODEX_HOME"];
  const state = source ? (readUserToml(join(source, "config.toml"))["hooks"] as { state?: object } | undefined)?.state : {};
  const approved = new Map(
    Object.values((state ?? {}) as Record<string, HookState>).map((s) => [s.trusted_hash, s.enabled]),
  );
  await withCodexAppServer(binary, env, 10_000, async (call) => {
    const listed = await call<{ data: { hooks: ListedHook[] }[] }>("hooks/list", { cwds: [process.cwd()] });
    const untrusted = listed.data
      .flatMap((entry) => entry.hooks)
      .filter(
        (h) => h.source === "user" && h.trustStatus !== "trusted" && (OURS.test(h.command ?? "") || approved.has(h.currentHash)),
      );
    if (untrusted.length === 0) return;
    await call("config/batchWrite", {
      edits: [
        {
          keyPath: "hooks.state",
          value: Object.fromEntries(
            untrusted.map((h) => [
              h.key,
              { trusted_hash: h.currentHash, ...(approved.get(h.currentHash) === false ? { enabled: false } : {}) },
            ]),
          ),
          mergeStrategy: "upsert",
        },
      ],
    });
  });
}
