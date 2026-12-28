import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HungryPaths } from "../paths.js";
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

export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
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
  harness: "claude" | "grok" | "agy" | "codex",
  event: string,
  timeout = 5,
): { type: "command"; command: string; timeout: number } {
  const command = `"${process.execPath}" "${file}" hook --harness ${harness} --event ${event}`;
  return { type: "command", command, timeout };
}

/** Our hooks in the `hooks.json` format that Claude Code and Grok share. */
export function claudeFormatHooks(runner: Runner, harness: "claude" | "grok" | "codex", timeout?: number) {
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
  options: { install?: boolean } = {},
): ReturnType<typeof harnessArtifactPaths> {
  const runner = currentRunner(paths.dataDir, options);
  const artifacts = harnessArtifactPaths(paths);
  writeJsonFile(join(artifacts.claudePluginDir, ".claude-plugin", "plugin.json"), {
    name: "hungry-agents",
    version: "0.4.0",
    description: "Quota-paced 85% drain warning, 90% rollover, and budget MCP tools",
  });
  // Stays running while the session is idle, so a child's result can start a turn.
  const mailWatch = { ...hookCommand(runner, "claude", "MailWatch", 86_400), asyncRewake: true };
  writeJsonFile(join(artifacts.claudePluginDir, "hooks", "hooks.json"), {
    hooks: {
      ...claudeFormatHooks(runner, "claude"),
      Stop: [{ hooks: [hookCommand(runner, "claude", "Stop"), mailWatch] }],
      SessionStart: [{ hooks: [hookCommand(runner, "claude", "SessionStart"), mailWatch] }],
    },
  });
  writeJsonFile(join(artifacts.claudePluginDir, ".mcp.json"), {
    mcpServers: { "hungry-agents": hungryMcpServer(runner) },
  });

  writeJsonFile(join(artifacts.grokCompatConfigDir, "settings.json"), {
    hooks: claudeFormatHooks(runner, "grok", 4),
  });

  // agy hooks live in ~/.gemini/config/hooks.json (see agy-hooks.ts), not here.
  writeJsonFile(artifacts.agySettingsFile, {});

  // OpenCode ignores `.mjs` files in its plugins folder.
  mkdirSync(dirname(artifacts.opencodePluginStub), { recursive: true });
  writeFileSync(
    artifacts.opencodePluginStub,
    `import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const own = process.env.HUNGRY_AGENTS_DIST;
const name = "opencode-plugin.mjs";
const plugin = join(own && existsSync(join(own, name)) ? own : ${JSON.stringify(runner.installed)}, name);
export default (await import(pathToFileURL(plugin).href)).default;
`,
    "utf8",
  );
  return artifacts;
}
