import { ensureRunner, type Runner } from "./runner.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HungryPaths } from "../paths.js";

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
  const thisFile = fileURLToPath(import.meta.url);
  let distDir = dirname(thisFile);
  if (!existsSync(join(distDir, "shim.mjs"))) {
    const candidateSibling = resolve(join(distDir, "..", "dist"));
    if (existsSync(join(candidateSibling, "shim.mjs"))) {
      distDir = candidateSibling;
    }
  }
  return {
    nodeExecPath: process.execPath,
    cliMjs: resolve(join(distDir, "cli.mjs")),
    shimMjs: resolve(join(distDir, "shim.mjs")),
    hookMjs: resolve(join(distDir, "hook.mjs")),
    mcpMjs: resolve(join(distDir, "mcp.mjs")),
    rexLaunchMjs: resolve(join(distDir, "rex-launch.mjs")),
    opencodePluginMjs: resolve(join(distDir, "opencode-plugin.mjs")),
  };
}

export function buildCrossPlatformHookCommand(
  bundles: DistBundlePaths,
  runner: Runner,
  harness: "claude" | "grok" | "agy",
  event:
    | "PreToolUse"
    | "PostToolUse"
    | "PreInvocation"
    | "Stop"
    | "StopFailure"
    | "SessionStart"
    | "MailWatch",
): string {
  return `"${bundles.nodeExecPath}" "${runner.file}" hook --harness ${harness} --event ${event}`;
}

export function ensureHarnessPluginArtifacts(
  paths: HungryPaths,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
  options: { install?: boolean } = {},
): {
  claudePluginDir: string;
  grokCompatConfigDir: string;
  agySettingsFile: string;
} {
  const runner = ensureRunner(paths.dataDir, dirname(bundles.hookMjs), options);
  const claudePluginDir = join(paths.pluginsDir, "claude-plugin");
  mkdirSync(join(claudePluginDir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(claudePluginDir, "hooks"), { recursive: true });

  writeFileSync(
    join(claudePluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify(
      {
        name: "hungry-agents",
        version: "0.4.0",
        description:
          "Quota-paced 85% drain warning, 90% wrap-up fuse, and budget MCP tools",
      },
      null,
      2,
    ),
    "utf8",
  );

  // Stays running while the session is idle, so a child's result can start a turn.
  const mailWatch = {
    type: "command",
    command: buildCrossPlatformHookCommand(bundles, runner, "claude", "MailWatch"),
    asyncRewake: true,
    timeout: 86_400,
  };

  writeFileSync(
    join(claudePluginDir, "hooks", "hooks.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "claude",
                    "PreToolUse",
                  ),
                  timeout: 5,
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "claude",
                    "PostToolUse",
                  ),
                  timeout: 5,
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "claude",
                    "Stop",
                  ),
                  timeout: 5,
                },
                mailWatch,
              ],
            },
          ],
          StopFailure: [
            {
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "claude",
                    "StopFailure",
                  ),
                  timeout: 5,
                },
              ],
            },
          ],
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "claude",
                    "SessionStart",
                  ),
                  timeout: 5,
                },
                mailWatch,
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  writeFileSync(
    join(claudePluginDir, ".mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          "hungry-agents": {
            command: bundles.nodeExecPath,
            args: [runner.file, "mcp"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const grokCompatConfigDir = join(paths.pluginsDir, "grok-compat");
  mkdirSync(grokCompatConfigDir, { recursive: true });
  writeFileSync(
    join(grokCompatConfigDir, "settings.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "grok",
                    "PreToolUse",
                  ),
                  timeout: 4,
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: ".*",
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "grok",
                    "PostToolUse",
                  ),
                  timeout: 4,
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "grok",
                    "Stop",
                  ),
                  timeout: 4,
                },
              ],
            },
          ],
          StopFailure: [
            {
              hooks: [
                {
                  type: "command",
                  command: buildCrossPlatformHookCommand(
                    bundles,
                    runner,
                    "grok",
                    "StopFailure",
                  ),
                  timeout: 4,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const agyDir = join(paths.pluginsDir, "agy");
  mkdirSync(agyDir, { recursive: true });
  const agySettingsFile = join(agyDir, "session-settings.json");
  // agy hooks live in ~/.gemini/config/hooks.json (see agy-hooks.ts), not here.
  writeFileSync(agySettingsFile, "{}\n", "utf8");

  const opencodeDir = join(paths.pluginsDir, "opencode");
  mkdirSync(opencodeDir, { recursive: true });
  // OpenCode ignores `.mjs` files in its plugins folder.
  const opencodePluginStub = join(opencodeDir, "hungry-agents.js");
  writeFileSync(
    opencodePluginStub,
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

  return { claudePluginDir, grokCompatConfigDir, agySettingsFile };
}

export interface HarnessArtifactPaths {
  claudePluginDir: string;
  grokCompatConfigDir: string;
  agySettingsFile: string;
  opencodePluginStub: string;
}

/** Install-time paths only (no writes). Session prep reads these after `install`. */
export function harnessArtifactPaths(paths: HungryPaths): HarnessArtifactPaths {
  return {
    claudePluginDir: join(paths.pluginsDir, "claude-plugin"),
    grokCompatConfigDir: join(paths.pluginsDir, "grok-compat"),
    agySettingsFile: join(paths.pluginsDir, "agy", "session-settings.json"),
    opencodePluginStub: join(paths.pluginsDir, "opencode", "hungry-agents.js"),
  };
}
