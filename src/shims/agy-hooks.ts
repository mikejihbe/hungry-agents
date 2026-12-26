import { homedir } from "node:os";
import { join } from "node:path";
import { PREAPPROVED_TOOLS } from "../mcp/preapproved.js";
import {
  type DistBundlePaths,
  hookCommand,
  hungryMcpServer,
  readJsonObject,
  resolveDistBundlePaths,
  writeJsonFile,
} from "./harness-artifacts.js";

export const HUNGRY_AGY_HOOK_SET_ID = "hungry-agents-fuse";

/**
 * agy reads hooks and MCP servers only from `$HOME/.gemini/config`. It ignores
 * GEMINI_CONFIG_DIR, so a per-profile copy is never loaded.
 */
function geminiFile(env: NodeJS.ProcessEnv, ...path: string[]): string {
  return join(env.HOME?.trim() || homedir(), ".gemini", ...path);
}

export function resolveAgyHooksJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  return geminiFile(env, "config", "hooks.json");
}

export function resolveAgyMcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return geminiFile(env, "config", "mcp_config.json");
}

/** Adds our hook set and MCP server to agy's config, next to whatever the user has there. */
export function ensureAgyProfileIntegration(
  env: NodeJS.ProcessEnv,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): { hooksFile: string; mcpFile: string } {
  const hook = (event: string) => hookCommand(bundles, "agy", event);
  const hooksFile = resolveAgyHooksJsonPath(env);
  writeJsonFile(hooksFile, {
    ...readJsonObject(hooksFile),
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

  const mcpFile = resolveAgyMcpConfigPath(env);
  const mcpConfig = readJsonObject(mcpFile);
  const mcpServers = { ...(mcpConfig.mcpServers as object | undefined), "hungry-agents": hungryMcpServer(bundles) };
  writeJsonFile(mcpFile, { ...mcpConfig, mcpServers });
  return { hooksFile, mcpFile };
}

/**
 * Value for agy's `--settings`: pre-approves our own MCP tools and CLI for one
 * session without writing to the user's settings. Their rules are carried over
 * in case the flag replaces `permissions` instead of merging into it.
 */
export function buildAgySessionSettings(env: NodeJS.ProcessEnv = process.env): string {
  const settings = readJsonObject(geminiFile(env, "antigravity-cli", "settings.json"));
  const permissions = (settings.permissions ?? {}) as { allow?: unknown };
  const allow = new Set<unknown>([
    ...(Array.isArray(permissions.allow) ? permissions.allow : []),
    ...PREAPPROVED_TOOLS.map((tool) => `mcp(hungry-agents/${tool})`),
    "command(hungry-agents)",
  ]);
  return JSON.stringify({ permissions: { ...permissions, allow: [...allow] } });
}
