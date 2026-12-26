import { ensureRunner } from "./runner.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { symlinkSync } from "node:fs";
import { HungryPaths, toSafeFileSlug } from "../paths.js";
import {
  DistBundlePaths,
  buildCrossPlatformHookCommand,
  harnessArtifactPaths,
  resolveDistBundlePaths,
} from "./harness-artifacts.js";

export type { DistBundlePaths } from "./harness-artifacts.js";
export {
  buildCrossPlatformHookCommand,
  ensureHarnessPluginArtifacts,
  harnessArtifactPaths,
  resolveDistBundlePaths,
} from "./harness-artifacts.js";
import { buildHungryAgentsSessionPreamble } from "../hooks/session-preamble.js";
import { loadConfig } from "../config/schema.js";
import { agentsDbPath } from "../orchestration/db.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import { FsStateStore } from "../state/fs-store.js";
import { AccountSpec, LeaseRecord, ModelTierSpec } from "../types.js";
import {
  buildAgySessionSettings,
  ensureAgyProfileIntegration,
  resolveAgyMcpConfigPath,
} from "./agy-hooks.js";
import {
  agyManagedPath,
  launchMcp,
  openCodeConfigContent,
  SharedMcpServers,
  syncAgyMcp,
  syncGrokMcp,
  writeClaudeMcpConfig,
} from "../mcp/shared.js";
import { permissionBypassFlag } from "../harness/permissions.js";
import { PREAPPROVED_TOOLS } from "../mcp/preapproved.js";
import {
  shareClaudeUserConfig,
  shareGrokUserConfig,
  userConfigDir,
  writeClaudeSessionSettings,
} from "./user-config.js";

const OPENCODE_SUBCOMMANDS = new Set([
  "upgrade", "update", "uninstall", "acp", "api", "debug", "auth", "mcp",
  "plugin", "models", "stats", "mini", "session", "service", "serve",
]);

/**
 * OpenCode's shared background server keeps the environment of whoever started
 * it, so a plugin there would see another session's lease. Only a session's own
 * server sees its own.
 */
export function withPrivateOpenCodeServer(argv: string[]): string[] {
  if (argv.some((a) => a === "--standalone" || a.startsWith("--server"))) {
    return argv;
  }
  if (argv[0] === "run") return ["run", "--standalone", ...argv.slice(1)];
  return OPENCODE_SUBCOMMANDS.has(argv[0] ?? "") ? argv : ["--standalone", ...argv];
}

function symlinkOpenCodePlugin(stubPath: string, profilePluginPath: string): void {
  if (!existsSync(stubPath)) return;
  try {
    if (existsSync(profilePluginPath)) return;
    mkdirSync(join(profilePluginPath, ".."), { recursive: true });
    symlinkSync(stubPath, profilePluginPath);
  } catch {
    try {
      if (!existsSync(profilePluginPath)) {
        writeFileSync(
          profilePluginPath,
          readFileSync(stubPath, "utf8"),
          "utf8",
        );
      }
    } catch {
      // install may not have run yet in dev/test
    }
  }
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
  dataDir: string,
  bundles: DistBundlePaths = resolveDistBundlePaths(),
): string {
  const runner = ensureRunner(dataDir, dirname(bundles.hookMjs));
  const hooksDir = join(grokHome, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const hooksFile = join(hooksDir, "hungry-agents.json");
  const hookEntry = (
    event: "PreToolUse" | "PostToolUse" | "Stop" | "StopFailure",
  ) => ({
    type: "command",
    command: buildCrossPlatformHookCommand(bundles, runner, "grok", event),
    timeout: 5,
  });
  writeFileSync(
    hooksFile,
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [{ matcher: ".*", hooks: [hookEntry("PreToolUse")] }],
          PostToolUse: [{ matcher: ".*", hooks: [hookEntry("PostToolUse")] }],
          Stop: [{ hooks: [hookEntry("Stop")] }],
          StopFailure: [{ hooks: [hookEntry("StopFailure")] }],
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
      const existing = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<
        string,
        unknown
      > & {
        provider?: Record<string, { name?: string }>;
      };
      const keys = Object.keys(existing);
      const minimalGenerated =
        keys.length > 0 &&
        keys.every(
          (k) => k === "$schema" || k === "model" || k === "small_model",
        );
      const generated =
        minimalGenerated ||
        Object.values(existing.provider ?? {}).some((p) =>
          String(p?.name ?? "").startsWith("Local Inference ("),
        );
      if (!generated) return;
    } catch {
      return;
    }
  }
  if (!account.collector_options.base_url) {
    if (modelSpec.model) {
      writeFileSync(
        cfgPath,
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            model: modelSpec.model,
            small_model: modelSpec.model,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    }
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
  const artifacts = harnessArtifactPaths(params.paths);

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

  // The user's real home, whatever config dirs the parent session was given.
  const userHome = (params.baseEnv ?? process.env).HOME || homedir();

  const env: NodeJS.ProcessEnv = {
    ...(params.baseEnv ?? process.env),
    ...params.account.env,
    HUNGRY_AGENTS_LEASE_ID: params.lease.lease_id,
    HUNGRY_AGENTS_ACCOUNT_ID: params.account.id,
    HUNGRY_AGENTS_TIER: params.lease.tier,
    HUNGRY_AGENTS_HANDOFF_FILE: params.handoffFilePath,
    HUNGRY_AGENTS_DIST: dirname(bundles.hookMjs),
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

  let userArgv = [...params.userArgv];

  // A broken shared file must not stop a session from starting.
  let sharedMcp: SharedMcpServers | null = null;
  try {
    sharedMcp = launchMcp(params.paths, env, params.account.tags);
  } catch (err) {
    process.stderr.write(`[hungry-agents] ${(err as Error).message}\n`);
  }

  const bypass = permissionBypassFlag({
    account: params.account,
    defaultMode: loadConfig(params.paths).defaults.permission_mode,
    argv: [...params.account.extra_args, ...params.userArgv],
  });
  // Claude Code refuses to start with its flag as root.
  const rootClaude =
    cli === "claude" && process.getuid?.() === 0 && !params.baseEnv?.IS_SANDBOX;

  // An imported transcript lives outside the worktree; let claude read that one file.
  const importFile = env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE?.trim();
  const importReadRule = importFile ? `,Read(/${importFile})` : "";

  if (cli === "claude") {
    env.CLAUDE_CONFIG_DIR = params.account.env.CLAUDE_CONFIG_DIR ?? profileDir;
    // A config dir the user chose is theirs to fill.
    if (!params.account.env.CLAUDE_CONFIG_DIR) {
      const source = userConfigDir({
        env: params.baseEnv ?? process.env,
        variable: "CLAUDE_CONFIG_DIR",
        fallback: join(userHome, ".claude"),
        managedRoot: params.paths.dataDir,
      });
      env.HUNGRY_AGENTS_USER_CLAUDE_CONFIG_DIR = source;
      shareClaudeUserConfig(userHome, source, profileDir);
      if (!argvHasFlag([...params.account.extra_args, ...userArgv], ["--settings"])) {
        const settings = writeClaudeSessionSettings(
          source,
          profileDir,
          // The one-time warning dialog would leave an unattended session waiting.
          bypass && !rootClaude ? { skipDangerousModePermissionPrompt: true } : {},
        );
        if (settings) injectedArgs.push("--settings", settings);
      }
    }
    injectedArgs.push("--plugin-dir", artifacts.claudePluginDir);
    const mcpFile = sharedMcp && writeClaudeMcpConfig(sharedMcp, env.CLAUDE_CONFIG_DIR!);
    // One token: `--mcp-config <files...>` would swallow a following prompt.
    if (mcpFile) injectedArgs.push(`--mcp-config=${mcpFile}`);
    if (!argvHasFlag(userArgv, ["--allowedTools", "--allowed-tools"])) {
      // Use `--allowedTools=...` single-token syntax so Commander variadic `<tools...>` never consumes positional `[prompt]`.
      injectedArgs.push(
        // Plugin-provided MCP tools are namespaced `mcp__plugin_<plugin>_<server>__`.
        `--allowedTools=${PREAPPROVED_TOOLS.map((t) => `mcp__plugin_hungry-agents_hungry-agents__${t}`).join(",")},Bash(hungry-agents *)${importReadRule}`,
      );
    }
    if (
      params.modelSpec.model &&
      !argvHasFlag(userArgv, ["--model", "-m"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
    if (
      params.modelSpec.effort &&
      !argvHasFlag(userArgv, ["--effort"])
    ) {
      injectedArgs.push("--effort", params.modelSpec.effort);
    }
  } else if (cli === "grok") {
    // Unified Grok Build CLI (2.x): per-account isolation via GROK_HOME —
    // auth ($GROK_HOME/auth.json), hooks ($GROK_HOME/hooks), and sessions all
    // live inside the profile. The legacy 1.x CLAUDE_CONFIG_DIR hook injection
    // is ignored by the unified CLI (verified); it stays as a harmless
    // fallback for anyone still running a 1.x binary.
    const grokHome = params.account.env.GROK_HOME ?? join(profileDir, "grok");
    env.GROK_HOME = grokHome;
    env.GROK_AUTH_PATH =
      params.account.env.GROK_AUTH_PATH ?? join(grokHome, "auth.json");
    mkdirSync(grokHome, { recursive: true, mode: 0o700 });
    if (!params.account.env.GROK_HOME) {
      const source = userConfigDir({
        env: params.baseEnv ?? process.env,
        variable: "GROK_HOME",
        fallback: join(userHome, ".grok"),
        managedRoot: params.paths.dataDir,
      });
      env.HUNGRY_AGENTS_USER_GROK_HOME = source;
      shareGrokUserConfig(userHome, source, grokHome);
    }
    ensureGrokProfileHooks(grokHome, params.paths.dataDir, bundles);
    if (sharedMcp) syncGrokMcp(sharedMcp, grokHome);
    env.CLAUDE_CONFIG_DIR =
      params.account.env.CLAUDE_CONFIG_DIR ?? artifacts.grokCompatConfigDir;
    if (!argvHasFlag(userArgv, ["--leader-socket"])) {
      injectedArgs.push("--leader-socket", join(profileDir, "leader.sock"));
    }
    if (
      params.modelSpec.model &&
      !argvHasFlag(userArgv, ["--model", "-m"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
    if (
      params.modelSpec.effort &&
      !argvHasFlag(userArgv, ["--effort", "--reasoning-effort"])
    ) {
      injectedArgs.push("--effort", params.modelSpec.effort);
    }
    if (
      !argvHasFlag(userArgv, [
        "--allow",
        "--allowedTools",
        "--allowed-tools",
        "--always-approve",
      ])
    ) {
      injectedArgs.push("--allow=Bash(hungry-agents *)");
    }
    // Grok's SessionStart hook cannot reach the model, so the opening note
    // goes into the system prompt instead.
    const rules = argvHasFlag(userArgv, ["--rules"])
      ? null
      : buildHungryAgentsSessionPreamble(
          params.lease.lease_id,
          loadConfig(params.paths),
          new FsStateStore(params.paths),
        );
    if (rules) injectedArgs.push(`--rules=${rules}`);
  } else if (cli === "agy") {
    ensureAgyProfileIntegration(env, bundles);
    if (sharedMcp) {
      syncAgyMcp(sharedMcp, resolveAgyMcpConfigPath(env), agyManagedPath(params.paths));
    }
    if (!argvHasFlag(userArgv, ["--settings"])) {
      injectedArgs.push("--settings", buildAgySessionSettings(env));
    }
    if (
      params.modelSpec.model &&
      !argvHasFlag(userArgv, ["--model"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
    if (
      params.modelSpec.effort &&
      !argvHasFlag(userArgv, ["--effort"])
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
      !argvHasFlag(userArgv, ["--model", "-m"])
    ) {
      injectedArgs.push("--model", params.modelSpec.model);
    }
  } else if (cli === "opencode") {
    env.OPENCODE_CONFIG_DIR =
      params.account.env.OPENCODE_CONFIG_DIR ?? profileDir;
    ensureOpenCodeProviderConfig(
      env.OPENCODE_CONFIG_DIR!,
      params.account,
      params.modelSpec,
    );
    const pluginsFolder = join(env.OPENCODE_CONFIG_DIR!, "plugins");
    mkdirSync(pluginsFolder, { recursive: true });
    symlinkOpenCodePlugin(
      artifacts.opencodePluginStub,
      join(pluginsFolder, "hungry-agents.js"),
    );
    rmSync(join(pluginsFolder, "hungry-agents.mjs"), { force: true });
    // Top-level interactive `opencode` rejects `--model` (`opencode.json` sets it);
    // `opencode run` only accepts `--model` after the `run` subcommand.
    if (
      userArgv[0] === "run" &&
      params.modelSpec.model &&
      !argvHasFlag(userArgv, ["--model", "-m"])
    ) {
      userArgv = ["run", "--model", params.modelSpec.model, ...userArgv.slice(1)];
    }
    if (sharedMcp) {
      const content = openCodeConfigContent(sharedMcp, env.OPENCODE_CONFIG_CONTENT);
      if (content) env.OPENCODE_CONFIG_CONTENT = content;
    }
    env.HUNGRY_AGENTS_NODE = process.execPath;
    env.HUNGRY_AGENTS_OPENCODE_MODE = userArgv[0] === "run" ? "run" : "tui";
    userArgv = withPrivateOpenCodeServer(userArgv);
  }

  if (bypass) {
    if (rootClaude) {
      process.stderr.write(
        "[hungry-agents] running as root, so claude keeps its permission prompts\n",
      );
    } else if (cli !== "opencode") {
      injectedArgs.push(bypass);
    } else if (userArgv[0] === "run") {
      userArgv = ["run", bypass, ...userArgv.slice(1)];
    } else if (!OPENCODE_SUBCOMMANDS.has(params.userArgv[0] ?? "")) {
      userArgv = [bypass, ...userArgv];
    }
  }

  return {
    env,
    finalArgv: [...injectedArgs, ...userArgv],
  };
}
