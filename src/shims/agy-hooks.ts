import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ensureRunner, userDataDir } from "./runner.js";
import {
  DistBundlePaths,
  buildCrossPlatformHookCommand,
  resolveDistBundlePaths,
} from "./harness-artifacts.js";
import { PREAPPROVED_TOOLS } from "../mcp/preapproved.js";

export const HUNGRY_AGY_HOOK_SET_ID = "hungry-agents-fuse";

/**
 * agy reads hooks and MCP servers only from `$HOME/.gemini/config`. It ignores
 * GEMINI_CONFIG_DIR, so a per-profile copy is never loaded.
 */
export function resolveAgyGeminiConfigDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(env.HOME?.trim() || homedir(), ".gemini", "config");
}

export function resolveAgyHooksJsonPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveAgyGeminiConfigDir(env), "hooks.json");
}

export function resolveAgyMcpConfigPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveAgyGeminiConfigDir(env), "mcp_config.json");
}

/** agy reads named hook sets from ~/.gemini/config/hooks.json (not --settings). */
export function ensureAgyProfileHooks(
  env: NodeJS.ProcessEnv,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): string {
  const hooksFile = resolveAgyHooksJsonPath(env);
  mkdirSync(join(hooksFile, ".."), { recursive: true });
  const runner = ensureRunner(userDataDir(env), dirname(bundles.hookMjs));

  const hookCmd = (
    event:
      | "PreToolUse"
      | "PostToolUse"
      | "PreInvocation"
      | "Stop"
      | "SessionStart",
  ) => ({
    type: "command" as const,
    command: buildCrossPlatformHookCommand(bundles, runner, "agy", event),
    timeout: 5,
  });

  const hungrySet: Record<string, unknown> = {
    enabled: true,
    PreToolUse: [
      {
        matcher: "*",
        hooks: [hookCmd("PreToolUse")],
      },
    ],
    PostToolUse: [
      {
        matcher: "*",
        hooks: [hookCmd("PostToolUse")],
      },
    ],
    Stop: [hookCmd("Stop")],
    // Only SessionStart and PreInvocation output can put text in front of the model.
    PreInvocation: [hookCmd("PreInvocation")],
    SessionStart: [hookCmd("SessionStart")],
  };

  let root: Record<string, unknown> = {};
  if (existsSync(hooksFile)) {
    try {
      root = JSON.parse(readFileSync(hooksFile, "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      root = {};
    }
  }
  root[HUNGRY_AGY_HOOK_SET_ID] = hungrySet;
  writeFileSync(hooksFile, JSON.stringify(root, null, 2) + "\n", "utf8");
  return hooksFile;
}

/** Merge Hungry Agents MCP tools into agy ~/.gemini/config/mcp_config.json. */
export function ensureAgyProfileMcp(
  env: NodeJS.ProcessEnv,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): string {
  const mcpFile = resolveAgyMcpConfigPath(env);
  mkdirSync(join(mcpFile, ".."), { recursive: true });
  const runner = ensureRunner(userDataDir(env), dirname(bundles.hookMjs));

  let root: Record<string, unknown> = {};
  if (existsSync(mcpFile)) {
    try {
      root = JSON.parse(readFileSync(mcpFile, "utf8")) as Record<string, unknown>;
    } catch {
      root = {};
    }
  }

  root.mcpServers = {
    ...(root.mcpServers as Record<string, unknown> | undefined),
    "hungry-agents": {
      command: bundles.nodeExecPath,
      args: [runner.file, "mcp"],
    },
  };
  writeFileSync(mcpFile, JSON.stringify(root, null, 2) + "\n", "utf8");
  return mcpFile;
}

/** Hooks + MCP for agy (Antigravity CLI customization dir). */
export function ensureAgyProfileIntegration(
  env: NodeJS.ProcessEnv,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): { hooksFile: string; mcpFile: string } {
  return {
    hooksFile: ensureAgyProfileHooks(env, bundles),
    mcpFile: ensureAgyProfileMcp(env, bundles),
  };
}

const HUNGRY_AGY_ALLOW_RULES = [
  ...PREAPPROVED_TOOLS.map((t) => `mcp(hungry-agents/${t})`),
  "command(hungry-agents)",
];

/**
 * Value for agy's `--settings`: pre-approves our own MCP tools and CLI for one
 * session without writing to the user's settings. Their rules are carried over
 * in case the flag replaces `permissions` instead of merging into it.
 */
export function buildAgySessionSettings(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const userFile = join(
    env.HOME?.trim() || homedir(),
    ".gemini",
    "antigravity-cli",
    "settings.json",
  );
  let permissions: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(userFile, "utf8")) as {
      permissions?: Record<string, unknown>;
    };
    permissions = parsed.permissions ?? {};
  } catch {
    // No readable user settings: only our rules apply.
  }
  const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
  return JSON.stringify({
    permissions: {
      ...permissions,
      allow: [...new Set([...allow, ...HUNGRY_AGY_ALLOW_RULES])],
    },
  });
}
