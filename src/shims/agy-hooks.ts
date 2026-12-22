import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandTilde } from "../paths.js";
import {
  DistBundlePaths,
  buildCrossPlatformHookCommand,
  resolveDistBundlePaths,
} from "./harness-artifacts.js";

export const HUNGRY_AGY_HOOK_SET_ID = "hungry-agents-fuse";

export function resolveAgyHooksJsonPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configHome = env.XDG_CONFIG_HOME
    ? expandTilde(env.XDG_CONFIG_HOME.trim())
    : join(homedir(), ".config");
  const geminiConfig =
    env.GEMINI_CONFIG_DIR?.trim() ||
    env.ANTIGRAVITY_CONFIG_DIR?.trim() ||
    join(configHome, "gemini", "config");
  return join(expandTilde(geminiConfig), "hooks.json");
}

/** agy reads named hook sets from ~/.gemini/config/hooks.json (not --settings). */
export function ensureAgyProfileHooks(
  env: NodeJS.ProcessEnv,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): string {
  const hooksFile = resolveAgyHooksJsonPath(env);
  mkdirSync(join(hooksFile, ".."), { recursive: true });

  const hookCmd = (
    event: "PreToolUse" | "PostToolUse" | "Stop" | "SessionStart",
  ) => ({
    type: "command" as const,
    command: buildCrossPlatformHookCommand(bundles, "agy", event),
    timeout: 5,
  });

  const hungrySet: Record<string, unknown> = {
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
    SessionStart: [
      {
        hooks: [hookCmd("SessionStart")],
      },
    ],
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