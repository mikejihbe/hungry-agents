import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HungryPaths, toSafeFileSlug } from "../paths.js";
import { agentsDbPath } from "../orchestration/db.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import { FsStateStore } from "../state/fs-store.js";
import { AccountSpec, LeaseRecord, ModelTierSpec } from "../types.js";

export interface DistBundlePaths {
  nodeExecPath: string;
  cliMjs: string;
  shimMjs: string;
  hookMjs: string;
  mcpMjs: string;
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
    opencodePluginMjs: resolve(join(distDir, "opencode-plugin.mjs")),
  };
}

export function buildCrossPlatformHookCommand(
  bundles: DistBundlePaths,
  harness: "claude" | "grok" | "agy",
  event: "PreToolUse" | "PostToolUse" | "Stop" | "SessionStart",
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
  writeFileSync(
    agySettingsFile,
    JSON.stringify(
      {
        hooks: {
          "hungry-agents-fuse": {
            enabled: true,
            PreToolUse: [
              {
                matcher: "*",
                hooks: [
                  {
                    type: "command",
                    command: buildCrossPlatformHookCommand(
                      bundles,
                      "agy",
                      "PreToolUse",
                    ),
                    timeout: 5,
                  },
                ],
              },
            ],
            PostToolUse: [
              {
                matcher: "*",
                hooks: [
                  {
                    type: "command",
                    command: buildCrossPlatformHookCommand(
                      bundles,
                      "agy",
                      "PostToolUse",
                    ),
                    timeout: 5,
                  },
                ],
              },
            ],
            Stop: [
              {
                type: "command",
                command: buildCrossPlatformHookCommand(bundles, "agy", "Stop"),
                timeout: 5,
              },
            ],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  return { claudePluginDir, grokCompatConfigDir, agySettingsFile };
}

function argvHasFlag(argv: string[], flags: string[]): boolean {
  for (const arg of argv) {
    for (const f of flags) {
      if (arg === f || arg.startsWith(`${f}=`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Writes the hungry-agents fuse hooks into a Grok profile's `GROK_HOME`.
 *
 * The unified Grok Build CLI (2.x) discovers Claude-format `hooks.json`
 * files under `$GROK_HOME/hooks/` but no longer honors `CLAUDE_CONFIG_DIR`,
 * so the per-launch hook injection the legacy 1.x CLI used is dead there.
 * Regenerated on every session launch: the hook commands embed the node
 * executable and bundle paths, which move between installs.
 */
export function ensureGrokProfileHooks(
  grokHome: string,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): string {
  const hooksDir = join(grokHome, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const hooksFile = join(hooksDir, "hungry-agents.json");
  const hookEntry = (event: "PreToolUse" | "PostToolUse" | "Stop") => ({
    type: "command",
    command: buildCrossPlatformHookCommand(bundles, "grok", event),
    timeout: 5,
  });
  writeFileSync(
    hooksFile,
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [{ matcher: ".*", hooks: [hookEntry("PreToolUse")] }],
          PostToolUse: [{ matcher: ".*", hooks: [hookEntry("PostToolUse")] }],
          Stop: [{ matcher: ".*", hooks: [hookEntry("Stop")] }],
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return hooksFile;
}

export function ensureOpenCodeProviderConfig(
  profileDir: string,
  account: AccountSpec,
  modelSpec: ModelTierSpec,
): void {
  const cfgPath = join(profileDir, "opencode.json");
  if (existsSync(cfgPath)) {
    // Regenerate configs hungry-agents generated (endpoint or key may have
    // changed); never touch a hand-edited profile config.
    try {
      const existing = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        provider?: Record<string, { name?: string }>;
      };
      const generated = Object.values(existing.provider ?? {}).some((p) =>
        String(p?.name ?? "").startsWith("Local Inference ("),
      );
      if (!generated) return;
    } catch {
      return;
    }
  }
  if (!account.collector_options.base_url) {
    return;
  }
  const fullModel = modelSpec.model ?? "omlx/Qwen3.5-122B-A10B-4bit";
  const modelKey = fullModel.includes("/")
    ? fullModel.split("/").slice(1).join("/")
    : fullModel;
  const providerKey = fullModel.includes("/")
    ? fullModel.split("/")[0]!
    : "omlx";
  const baseUrlRoot = account.collector_options.base_url
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "");
  const baseUrl = `${baseUrlRoot}/v1`;
  const apiKey = account.collector_options.api_key ?? "local-no-key";

  writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: `${providerKey}/${modelKey}`,
        small_model: `${providerKey}/${modelKey}`,
        provider: {
          [providerKey]: {
            npm: "@ai-sdk/openai-compatible",
            name: `Local Inference (${account.id})`,
            options: {
              baseURL: baseUrl,
              apiKey,
            },
            models: {
              [modelKey]: {
                name: modelKey,
                tool_call: true,
                reasoning: true,
                limit: {
                  context: 131072,
                  output: 16384,
                },
              },
            },
          },
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

export function prepareSessionLaunchConfig(params: {
  account: AccountSpec;
  modelSpec: ModelTierSpec;
  lease: LeaseRecord;
  handoffFilePath: string;
  userArgv: string[];
  paths: HungryPaths;
  bundles?: DistBundlePaths;
  baseEnv?: NodeJS.ProcessEnv;
}): { env: NodeJS.ProcessEnv; finalArgv: string[] } {
  const bundles = params.bundles ?? resolveDistBundlePaths();
  const artifacts = ensureHarnessPluginArtifacts(params.paths, bundles);

  const profileDir =
    params.account.profile_dir ??
    join(params.paths.profilesDir, toSafeFileSlug(params.account.id));
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(profileDir, 0o700);
    } catch {
      // ignore
    }
  }

  const env: NodeJS.ProcessEnv = {
    ...(params.baseEnv ?? process.env),
    ...params.account.env,
    HUNGRY_AGENTS_LEASE_ID: params.lease.lease_id,
    HUNGRY_AGENTS_ACCOUNT_ID: params.account.id,
    HUNGRY_AGENTS_TIER: params.lease.tier,
    HUNGRY_AGENTS_HANDOFF_FILE: params.handoffFilePath,
  };

  const store = new FsStateStore(params.paths);
  const rootLeaseId =
    resolveRootLeaseId(store, params.lease.lease_id) ?? params.lease.lease_id;
  env.HUNGRY_AGENTS_ROOT_LEASE_ID = rootLeaseId;
  if (params.lease.parent_lease_id) {
    env.HUNGRY_AGENTS_PARENT_LEASE_ID = params.lease.parent_lease_id;
  }
  env.HUNGRY_AGENTS_AGENTS_DB = agentsDbPath(params.paths);

  const injectedArgs: string[] = [...params.account.extra_args];
  const cli = params.account.cli;

  if (cli === "claude") {
    env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR ?? profileDir;
    injectedArgs.push("--plugin-dir", artifacts.claudePluginDir);
    if (
      params.modelSpec.model &&
      !argvHasFlag(params.userArgv, ["--model", "-m"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
    if (
      params.modelSpec.effort &&
      !argvHasFlag(params.userArgv, ["--effort"])
    ) {
      injectedArgs.push("--effort", params.modelSpec.effort);
    }
  } else if (cli === "grok") {
    // Unified Grok Build CLI (2.x): per-account isolation via GROK_HOME —
    // auth ($GROK_HOME/auth.json), hooks ($GROK_HOME/hooks), and sessions all
    // live inside the profile. The legacy 1.x CLAUDE_CONFIG_DIR hook injection
    // is ignored by the unified CLI (verified); it stays as a harmless
    // fallback for anyone still running a 1.x binary.
    const grokHome = env.GROK_HOME ?? join(profileDir, "grok");
    env.GROK_HOME = grokHome;
    env.GROK_AUTH_PATH = env.GROK_AUTH_PATH ?? join(grokHome, "auth.json");
    mkdirSync(grokHome, { recursive: true, mode: 0o700 });
    ensureGrokProfileHooks(grokHome, bundles);
    env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR ?? artifacts.grokCompatConfigDir;
    if (!argvHasFlag(params.userArgv, ["--leader-socket"])) {
      injectedArgs.push("--leader-socket", join(profileDir, "leader.sock"));
    }
    if (
      params.modelSpec.model &&
      !argvHasFlag(params.userArgv, ["--model", "-m"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
    if (
      params.modelSpec.effort &&
      !argvHasFlag(params.userArgv, ["--effort", "--reasoning-effort"])
    ) {
      injectedArgs.push("--effort", params.modelSpec.effort);
    }
  } else if (cli === "agy") {
    if (!argvHasFlag(params.userArgv, ["--settings"])) {
      injectedArgs.push("--settings", artifacts.agySettingsFile);
    }
    if (
      params.modelSpec.model &&
      !argvHasFlag(params.userArgv, ["--model"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
    if (
      params.modelSpec.effort &&
      !argvHasFlag(params.userArgv, ["--effort"])
    ) {
      injectedArgs.push("--effort", params.modelSpec.effort);
    }
  } else if (cli === "cursor") {
    // cursor-agent encodes effort in the model id (e.g. `claude-opus-5-thinking-high`);
    // it has no separate --effort flag. Isolated (named) accounts carry their
    // file-store sign-in via account.env (AGENT_CLI_CREDENTIAL_STORE=file plus a
    // redirected home/config dir — see shims/cursor-isolation.ts), which is
    // merged above; unnamed accounts share the machine-wide keychain sign-in.
    if (
      params.modelSpec.model &&
      !argvHasFlag(params.userArgv, ["--model", "-m"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
  } else if (cli === "opencode") {
    env.OPENCODE_CONFIG_DIR = env.OPENCODE_CONFIG_DIR ?? profileDir;
    ensureOpenCodeProviderConfig(
      env.OPENCODE_CONFIG_DIR,
      params.account,
      params.modelSpec,
    );
    const pluginsFolder = join(env.OPENCODE_CONFIG_DIR, "plugins");
    mkdirSync(pluginsFolder, { recursive: true });
    const wrapperPluginPath = join(pluginsFolder, "hungry-agents.mjs");
    if (!existsSync(wrapperPluginPath)) {
      writeFileSync(
        wrapperPluginPath,
        `export { HungryAgentsOpenCodePlugin, default } from ${JSON.stringify(bundles.opencodePluginMjs)};\n`,
        "utf8",
      );
    }
    if (
      params.modelSpec.model &&
      !argvHasFlag(params.userArgv, ["--model", "-m"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
  }

  return {
    env,
    finalArgv: [...injectedArgs, ...params.userArgv],
  };
}
