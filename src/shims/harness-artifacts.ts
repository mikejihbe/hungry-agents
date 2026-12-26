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
  return `"${bundles.nodeExecPath}" "${bundles.hookMjs}" --harness ${harness} --event ${event}`;
}

export function ensureHarnessPluginArtifacts(
  paths: HungryPaths,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): {
  claudePluginDir: string;
  grokCompatConfigDir: string;
  agySettingsFile: string;
} {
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
    command: buildCrossPlatformHookCommand(bundles, "claude", "MailWatch"),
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
            args: [bundles.mcpMjs],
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
    `export { default } from ${JSON.stringify(bundles.opencodePluginMjs)};\n`,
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
