/** What Codex CLI needs written into an account's `CODEX_HOME`. */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "smol-toml";
import { writeFileAtomic } from "../files.js";
import { withCodexAppServer } from "../harness/codex-app-server.js";
import { PREAPPROVED_TOOLS } from "../mcp/preapproved.js";
import type { SharedMcpServer, SharedMcpServers } from "../mcp/shared.js";
import {
  claudeFormatHooks,
  currentRunner,
  hookCommand,
  hungryMcpServer,
  readJsonObject,
} from "./harness-artifacts.js";
import { readJson } from "../mcp/shared.js";
import { runnerPath } from "./runner.js";
import { readUserToml } from "./user-config.js";
import { atomicWriteJson } from "../state/fs-store.js";

/** The layer we add with `--profile`, so the user's `config.toml` is never rewritten. */
export const CODEX_PROFILE = "hungry-agents";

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

export const codexHookFiles = (home: string) => ({
  hooks: join(home, "hooks.json"),
  copiedHooks: join(home, ".hungry-agents-user-hooks.json"),
});

/** The hooks a user set up, in `hooks.json` and inline in `config.toml`. */
function userHooks(source: string): HookEvents {
  const { state: _, ...inline } = (readUserToml(join(source, "config.toml"))["hooks"] ?? {}) as HookEvents;
  const events: HookEvents = { ...(readJsonObject(codexHookFiles(source).hooks)["hooks"] as HookEvents | undefined) };
  for (const [event, groups] of Object.entries(inline)) events[event] = [...(events[event] ?? []), ...groups];
  return events;
}

const CODEX_HOOK = '" hook --harness codex ';

export function removeCodexHooks(root: Record<string, unknown>, dataDir: string): void {
  const hooks = (root["hooks"] ?? {}) as HookEvents;
  const signature = `"${runnerPath(dataDir)}${CODEX_HOOK}`;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks)) return [group];
      const others = group.hooks.filter((hook) => !String(hook?.command ?? "").includes(signature));
      if (others.length === group.hooks.length) return [group];
      return others.length ? [{ ...group, hooks: others }] : [];
    });
    if (kept.length) hooks[event] = kept;
    else if (groups.length) delete hooks[event];
  }
}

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
  const { hooks: file, copiedHooks: record } = codexHookFiles(home);
  const root = readJson(file);
  const hooks = { ...(root["hooks"] as HookEvents | undefined) };
  const copied = (readJsonObject(record)) as HookEvents;
  const theirs = source && source !== home ? userHooks(source) : {};
  for (const event of new Set([...Object.keys(hooks), ...Object.keys(theirs), ...Object.keys(ours)])) {
    const kept = (hooks[event] ?? []).filter(
      (g) => !g.hooks?.some((h) => h.command?.includes(CODEX_HOOK)) && !copied[event]?.some((c) => isDeepStrictEqual(c, g)),
    );
    hooks[event] = [...kept, ...(theirs[event] ?? []), ...(ours[event] ?? [])];
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  atomicWriteJson(file, { ...root, hooks });
  atomicWriteJson(record, theirs);
}

/** Lets `hungry-agents` run without a prompt, and outside the sandbox that would block its state. */
export function ensureCodexRules(file: string): void {
  writeFileAtomic(file, 'prefix_rule(pattern=["hungry-agents"], decision="allow")\n');
}

const codexServer = ({ url, headers, command, args, env }: SharedMcpServer) =>
  url ? { url, http_headers: headers } : { command, args: args ?? [], env };

/**
 * Writes our profile layer: the user's own `config.toml`, then the tier's
 * effort, our MCP server and the shared ones.
 */
export function writeCodexProfile(params: {
  file: string;
  dataDir: string;
  /** As configured, or as the user typed it; codex refuses one it does not know. */
  effort?: string | undefined;
  sharedMcp: SharedMcpServers | null;
  /** Codex gives an MCP server only the variables named for it. */
  envNames: string[];
  trustDir?: string | undefined;
  userConfig?: Record<string, unknown>;
}): string {
  const { file, effort, trustDir } = params;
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
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Headers and env often hold tokens.
  writeFileAtomic(file, stringify(config), { mode: 0o600 });
  return file;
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
        (h) => h.source === "user" && h.trustStatus !== "trusted" && (h.command?.includes(CODEX_HOOK) || approved.has(h.currentHash)),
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
