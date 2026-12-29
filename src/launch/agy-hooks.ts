import { homedir } from "node:os";
import { join } from "node:path";
import { PREAPPROVED_TOOLS } from "../mcp/preapproved.js";
import { readJson, writePrivate } from "../mcp/shared.js";
import {
  currentRunner,
  hookCommand,
  hungryMcpServer,
  readJsonObject,
} from "./harness-artifacts.js";
import { userDataDir } from "./runner.js";

export const HUNGRY_AGY_HOOK_SET_ID = "hungry-agents";
/** With the name releases up to 0.4 used, whose hooks would run beside ours. */
export const OUR_AGY_HOOK_SETS = [HUNGRY_AGY_HOOK_SET_ID, "hungry-agents-fuse"];

/**
 * agy reads hooks and MCP servers only from `$HOME/.gemini/config`. It ignores
 * GEMINI_CONFIG_DIR, so a per-profile copy is never loaded.
 */
function geminiFile(env: NodeJS.ProcessEnv, ...path: string[]): string {
  return join(env["HOME"]?.trim() || homedir(), ".gemini", ...path);
}

export function resolveAgyHooksJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  return geminiFile(env, "config", "hooks.json");
}

export function resolveAgyMcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return geminiFile(env, "config", "mcp_config.json");
}

/** Adds our hook set and MCP server to agy's config, next to whatever the user has there. */
export function ensureAgyProfileIntegration(env: NodeJS.ProcessEnv): { hooksFile: string; mcpFile: string } {
  const runner = currentRunner(userDataDir(env));
  const hook = (event: string) => hookCommand(runner, "agy", event);
  const hooksFile = resolveAgyHooksJsonPath(env);
  const mcpFile = resolveAgyMcpConfigPath(env);
  // Both are read before either is written, so a file we can't read leaves both as they were.
  const hooks = readJson(hooksFile);
  const mcpConfig = readJson(mcpFile);
  const write = (file: string, value: object) => writePrivate(file, JSON.stringify(value, null, 2) + "\n");
  const others = Object.entries(hooks).filter(([name]) => !OUR_AGY_HOOK_SETS.includes(name));
  write(hooksFile, {
    ...Object.fromEntries(others),
    [HUNGRY_AGY_HOOK_SET_ID]: {
      enabled: true,
      PreToolUse: [{ matcher: "*", hooks: [hook("PreToolUse")] }],
      PostToolUse: [{ matcher: "*", hooks: [hook("PostToolUse")] }],
      Stop: [hook("Stop")],
      // Only SessionStart and PreInvocation output can put text in front of the model.
      PreInvocation: [hook("PreInvocation")],
      SessionStart: [hook("SessionStart")],
    },
  });

  const mcpServers = { ...(mcpConfig["mcpServers"] as object | undefined), "hungry-agents": hungryMcpServer(runner) };
  write(mcpFile, { ...mcpConfig, mcpServers });
  return { hooksFile, mcpFile };
}

/**
 * Value for agy's `--settings`: pre-approves our own MCP tools and CLI for one
 * session without writing to the user's settings. Their rules are carried over
 * in case the flag replaces `permissions` instead of merging into it.
 * `trustDir` is trusted for this session, so agy does not ask about it.
 */
export function buildAgySessionSettings(env: NodeJS.ProcessEnv = process.env, trustDir?: string): string {
  const settings = readJsonObject(geminiFile(env, "antigravity-cli", "settings.json"));
  const permissions = (settings["permissions"] ?? {}) as { allow?: unknown };
  const allow = new Set<unknown>([
    ...(Array.isArray(permissions.allow) ? permissions.allow : []),
    ...PREAPPROVED_TOOLS.map((tool) => `mcp(hungry-agents/${tool})`),
    "command(hungry-agents)",
  ]);
  const trusted = Array.isArray(settings["trustedWorkspaces"]) ? (settings["trustedWorkspaces"] as unknown[]) : [];
  return JSON.stringify({
    permissions: { ...permissions, allow: [...allow] },
    ...(trustDir ? { trustedWorkspaces: [...new Set([...trusted, trustDir])] } : {}),
  });
}
