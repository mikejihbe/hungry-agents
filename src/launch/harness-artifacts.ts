import type { HookHarness } from "../hooks/adapters.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRunner, type Runner } from "./runner.js";

export interface DistBundlePaths {
  nodeExecPath: string;
  distDir: string;
  cliMjs: string;
  sessionMjs: string;
  hookMjs: string;
  mcpMjs: string;
  rexLaunchMjs: string;
}

export function resolveDistBundlePaths(): DistBundlePaths {
  const here = dirname(fileURLToPath(import.meta.url));
  // Tests are bundled next to `dist`, not in it.
  const distDir = [here, resolve(here, "..", "dist")].find((dir) => existsSync(join(dir, "session.mjs"))) ?? here;
  return {
    nodeExecPath: process.execPath,
    distDir,
    cliMjs: join(distDir, "cli.mjs"),
    sessionMjs: join(distDir, "session.mjs"),
    hookMjs: join(distDir, "hook.mjs"),
    mcpMjs: join(distDir, "mcp.mjs"),
    rexLaunchMjs: join(distDir, "rex-launch.mjs"),
  };
}

/** A JSON object from disk; empty when the file is missing or not readable as one. */
export function readJsonObject(file: string): Record<string, unknown> {
  try {
    return Object(JSON.parse(readFileSync(file, "utf8"))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** The script that harness settings name instead of this build; see `runner.ts`. */
export function currentRunner(dataDir: string, options?: { install?: boolean }): Runner {
  return ensureRunner(dataDir, resolveDistBundlePaths().distDir, options);
}

export function hookCommand(
  { file }: Runner,
  harness: Exclude<HookHarness, "opencode">,
  event: string,
  timeout = 5,
): { type: "command"; command: string; timeout: number } {
  const command = `"${process.execPath}" "${file}" hook --harness ${harness} --event ${event}`;
  return { type: "command", command, timeout };
}

/** Our hooks in the `hooks.json` format that Claude Code and Grok share. */
export function claudeFormatHooks(runner: Runner, harness: Exclude<HookHarness, "opencode" | "agy">, timeout?: number) {
  const hook = (event: string) => hookCommand(runner, harness, event, timeout);
  return {
    PreToolUse: [{ matcher: ".*", hooks: [hook("PreToolUse")] }],
    PostToolUse: [{ matcher: ".*", hooks: [hook("PostToolUse")] }],
    Stop: [{ hooks: [hook("Stop")] }],
    StopFailure: [{ hooks: [hook("StopFailure")] }],
  };
}

export function hungryMcpServer({ file }: Runner): { command: string; args: string[] } {
  return { command: process.execPath, args: [file, "mcp"] };
}
