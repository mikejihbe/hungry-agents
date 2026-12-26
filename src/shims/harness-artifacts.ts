import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HungryPaths } from "../paths.js";

export interface DistBundlePaths {
  nodeExecPath: string;
  cliMjs: string;
  shimMjs: string;
  hookMjs: string;
  mcpMjs: string;
  rexLaunchMjs: string;
  opencodePluginMjs: string;
}

export function resolveDistBundlePaths(): DistBundlePaths {
  const here = dirname(fileURLToPath(import.meta.url));
  // Tests are bundled next to `dist`, not in it.
  const distDir = [here, resolve(here, "..", "dist")].find((dir) => existsSync(join(dir, "shim.mjs"))) ?? here;
  return {
    nodeExecPath: process.execPath,
    cliMjs: join(distDir, "cli.mjs"),
    shimMjs: join(distDir, "shim.mjs"),
    hookMjs: join(distDir, "hook.mjs"),
    mcpMjs: join(distDir, "mcp.mjs"),
    rexLaunchMjs: join(distDir, "rex-launch.mjs"),
    opencodePluginMjs: join(distDir, "opencode-plugin.mjs"),
  };
}

export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

/** A JSON object from disk; empty when the file is missing or not readable as one. */
export function readJsonObject(file: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function hookCommand(
  bundles: DistBundlePaths,
  harness: "claude" | "grok" | "agy",
  event: string,
  timeout = 5,
): { type: "command"; command: string; timeout: number } {
  const command = `"${bundles.nodeExecPath}" "${bundles.hookMjs}" --harness ${harness} --event ${event}`;
  return { type: "command", command, timeout };
}

/** Our hooks in the `hooks.json` format that Claude Code and Grok share. */
export function claudeFormatHooks(bundles: DistBundlePaths, harness: "claude" | "grok", timeout?: number) {
  const hook = (event: string) => hookCommand(bundles, harness, event, timeout);
  return {
    PreToolUse: [{ matcher: ".*", hooks: [hook("PreToolUse")] }],
    PostToolUse: [{ matcher: ".*", hooks: [hook("PostToolUse")] }],
    Stop: [{ hooks: [hook("Stop")] }],
    StopFailure: [{ hooks: [hook("StopFailure")] }],
  };
}

export function hungryMcpServer(bundles: DistBundlePaths): { command: string; args: string[] } {
  return { command: bundles.nodeExecPath, args: [bundles.mcpMjs] };
}

/** Where `install` puts the files that sessions load. */
export function harnessArtifactPaths(paths: HungryPaths) {
  return {
    claudePluginDir: join(paths.pluginsDir, "claude-plugin"),
    grokCompatConfigDir: join(paths.pluginsDir, "grok-compat"),
    agySettingsFile: join(paths.pluginsDir, "agy", "session-settings.json"),
    opencodePluginStub: join(paths.pluginsDir, "opencode", "hungry-agents.js"),
  };
}

export function ensureHarnessPluginArtifacts(
  paths: HungryPaths,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): ReturnType<typeof harnessArtifactPaths> {
  const artifacts = harnessArtifactPaths(paths);
  writeJsonFile(join(artifacts.claudePluginDir, ".claude-plugin", "plugin.json"), {
    name: "hungry-agents",
    version: "0.4.0",
    description: "Quota-paced 85% drain warning, 90% wrap-up fuse, and budget MCP tools",
  });
  // Stays running while the session is idle, so a child's result can start a turn.
  const mailWatch = { ...hookCommand(bundles, "claude", "MailWatch", 86_400), asyncRewake: true };
  writeJsonFile(join(artifacts.claudePluginDir, "hooks", "hooks.json"), {
    hooks: {
      ...claudeFormatHooks(bundles, "claude"),
      Stop: [{ hooks: [hookCommand(bundles, "claude", "Stop"), mailWatch] }],
      SessionStart: [{ hooks: [hookCommand(bundles, "claude", "SessionStart"), mailWatch] }],
    },
  });
  writeJsonFile(join(artifacts.claudePluginDir, ".mcp.json"), {
    mcpServers: { "hungry-agents": hungryMcpServer(bundles) },
  });

  writeJsonFile(join(artifacts.grokCompatConfigDir, "settings.json"), {
    hooks: claudeFormatHooks(bundles, "grok", 4),
  });

  // agy hooks live in ~/.gemini/config/hooks.json (see agy-hooks.ts), not here.
  writeJsonFile(artifacts.agySettingsFile, {});

  // OpenCode ignores `.mjs` files in its plugins folder.
  mkdirSync(dirname(artifacts.opencodePluginStub), { recursive: true });
  writeFileSync(
    artifacts.opencodePluginStub,
    `export { default } from ${JSON.stringify(bundles.opencodePluginMjs)};\n`,
    "utf8",
  );
  return artifacts;
}
