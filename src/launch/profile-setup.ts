import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { IMPORT_CONTEXT_FILE_ENV } from "../session/import-context.js";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stripTrailingV1 } from "../config/opencode-endpoint.js";
import { loadConfig } from "../config/schema.js";
import {
  claudeConfigDir,
  codexHome,
  grokEnv,
  opencodeConfigDir,
  SIGN_IN_VARS,
  signInVars,
  unsignedEnv,
} from "../harness/account-home.js";
import { hasFlag } from "../harness/argv.js";
import { permissionBypassFlag } from "../harness/permissions.js";
import { buildHungryAgentsSessionPreamble } from "../hooks/session-preamble.js";
import { PREAPPROVED_TOOLS } from "../mcp/preapproved.js";
import { launchMcp } from "../mcp/registry.js";
import {
  openCodeConfigContent,
  type SharedMcpServers,
  syncAgyMcp,
  syncGrokMcp,
  withoutGrokMcp,
  writeClaudeMcpConfig,
} from "../mcp/shared.js";
import { agentsDbPath } from "../orchestration/db.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import { type HungryPaths } from "../paths.js";
import { atomicWriteJson, FsStateStore } from "../state/fs-store.js";
import type { AccountSpec, HarnessId, HungryConfig, LeaseRecord, ModelTierSpec } from "../types.js";
import { buildAgySessionSettings, ensureAgyProfileIntegration } from "./agy-hooks.js";
import { CODEX_PROFILE, ensureCodexHooks, ensureCodexRules, writeCodexProfile } from "./codex.js";
import {
  claudeFormatHooks,
  currentRunner,
  readJsonObject,
  resolveDistBundlePaths,
} from "./harness-artifacts.js";
import { HARNESS_FOOTPRINT } from "./harness-footprint.js";
import {
  shareUserConfig,
  isInside,
  mergeCursorConfig,
  mergeGrokConfig,
  readUserToml,
  userConfigDir,
  writeClaudeSessionSettings,
} from "./user-config.js";

const OPENCODE_SUBCOMMANDS = new Set([
  "upgrade", "update", "uninstall", "acp", "api", "debug", "auth", "mcp",
  "plugin", "models", "stats", "mini", "session", "service", "serve",
]);

/** Adds a session flag where opencode accepts it; subcommands other than `run` take none. */
function withOpenCodeFlag(argv: string[], flag: string): string[] {
  if (argv[0] === "run") return ["run", flag, ...argv.slice(1)];
  return OPENCODE_SUBCOMMANDS.has(argv[0] ?? "") ? argv : [flag, ...argv];
}

/**
 * OpenCode's shared background server keeps the environment of whoever started
 * it, so a plugin there would see another session's lease. Only a session's own
 * server sees its own.
 */
export function withPrivateOpenCodeServer(argv: string[]): string[] {
  const chosen = argv.some((a) => a === "--standalone" || a.startsWith("--server"));
  return chosen ? argv : withOpenCodeFlag(argv, "--standalone");
}

function linkOpenCodePlugin(stubPath: string, pluginPath: string): void {
  if (!existsSync(stubPath) || existsSync(pluginPath)) return;
  rmSync(pluginPath, { force: true }); // a link whose target is gone
  try {
    symlinkSync(stubPath, pluginPath);
  } catch {
    // Windows may refuse symlinks.
    writeFileSync(pluginPath, readFileSync(stubPath, "utf8"), "utf8");
  }
}

/**
 * Writes our hooks into a Grok profile's `GROK_HOME`.
 *
 * The unified Grok Build CLI (2.x) discovers Claude-format `hooks.json`
 * files under `$GROK_HOME/hooks/` but no longer honors `CLAUDE_CONFIG_DIR`,
 * so the per-launch hook injection the legacy 1.x CLI used is dead there.
 */
export function ensureGrokProfileHooks(hooksFile: string, dataDir: string): string {
  atomicWriteJson(hooksFile, { hooks: claudeFormatHooks(currentRunner(dataDir), "grok") });
  return hooksFile;
}

/** False for a config the user wrote or edited, which is never touched. */
function isGeneratedOpenCodeConfig(file: string): boolean {
  const config = readJsonObject(file);
  const providers = Object.values((config["provider"] ?? {}) as Record<string, { name?: string } | null>);
  const keys = Object.keys(config);
  const onlyOurKeys = keys.every((key) => ["$schema", "model", "small_model", "provider"].includes(key));
  const local = providers.length > 0 && providers.every((p) => String(p?.name ?? "").startsWith("Local Inference ("));
  // Without a provider we write exactly these three, with one model for both.
  const plain =
    !config["provider"] && keys.length === 3 && Boolean(config["$schema"]) && config["model"] === config["small_model"];
  return onlyOurKeys && (local || plain);
}

export function ensureOpenCodeProviderConfig(
  file: string,
  account: AccountSpec,
  modelSpec: ModelTierSpec,
): void {
  if (existsSync(file) && !isGeneratedOpenCodeConfig(file)) return;
  const write = (model: string, provider?: object) =>
    atomicWriteJson(file, {
      $schema: "https://opencode.ai/config.json",
      model,
      small_model: model,
      ...(provider ? { provider } : {}),
    });

  const { base_url: baseUrl, api_key: apiKey = "local-no-key" } = account.collector_options;
  if (!baseUrl) {
    if (modelSpec.model) write(modelSpec.model);
    return;
  }
  const [, providerKey = "omlx", modelKey] = (modelSpec.model ?? "Qwen3.5-122B-A10B-4bit").match(
    /^(?:([^/]*)\/)?(.*)$/,
  ) as unknown as [string, string | undefined, string];
  write(`${providerKey}/${modelKey}`, {
    [providerKey]: {
      npm: "@ai-sdk/openai-compatible",
      name: `Local Inference (${account.id})`,
      options: { baseURL: `${stripTrailingV1(baseUrl)}/v1`, apiKey },
      models: {
        [modelKey]: {
          name: modelKey,
          tool_call: true,
          reasoning: true,
          limit: { context: 131072, output: 16384 },
        },
      },
    },
  });
}

/** Marks a `CLAUDE_CODE_SANDBOXED` that we set, so a child session does not inherit it. */
const SET_SANDBOXED = "HUNGRY_AGENTS_SET_SANDBOXED";

/** A session about to start; each harness adds what it needs to `env` and `argv`. */
interface Launch {
  account: AccountSpec;
  modelSpec: ModelTierSpec;
  leaseId: string;
  profileDir: string;
  paths: HungryPaths;
  sharedMcp: SharedMcpServers | null;
  /** What we were started with, before any account settings. */
  baseEnv: NodeJS.ProcessEnv;
  /** The flag that turns the harness's permission prompts off, if they should be. */
  bypass: string | null;
  /** Whether to open the session's folder without the harness's trust dialog. */
  trustFolder: boolean;
  config: HungryConfig;
  env: NodeJS.ProcessEnv;
  /** Our flags, which go before the user's. */
  injected: string[];
  userArgv: string[];
}

function userPassed(launch: Launch, ...flags: string[]): boolean {
  return hasFlag(launch.userArgv, ...flags);
}

/** Passes `flag value` unless the user already chose one, under any of its names. */
function injectDefault(launch: Launch, flag: string, value: string | undefined, ...aliases: string[]): void {
  const argv = flag === "--model" ? [...launch.account.extra_args, ...launch.userArgv] : launch.userArgv;
  if (value && !hasFlag(argv, flag, ...aliases)) launch.injected.push(flag, value);
}

/** The user's real home, whatever config dirs the parent session was given. */
function userHome({ baseEnv }: Launch): string {
  // An isolated cursor session has a HOME of ours, and hands the real one down.
  return baseEnv["HUNGRY_AGENTS_USER_HOME"] || baseEnv["HOME"] || homedir();
}

/** The user's own config dir, or null when the account names one of theirs. */
function userConfigSource(launch: Launch, variable: "CLAUDE_CONFIG_DIR" | "GROK_HOME" | "CODEX_HOME", folder: string): string | null {
  // `login grok` records a folder of ours here; only one of the user's own is theirs to fill.
  const named = launch.account.env[variable];
  if (named && !isInside(launch.paths.dataDir, named)) return null;
  const source = userConfigDir({
    env: launch.baseEnv,
    variable,
    fallback: join(userHome(launch), folder),
    managedRoot: launch.paths.dataDir,
  });
  launch.env[`HUNGRY_AGENTS_USER_${variable}`] = source;
  return source;
}

function permissionFlag(account: AccountSpec, config: HungryConfig, baseEnv: NodeJS.ProcessEnv, argv: string[]) {
  const flag = permissionBypassFlag({ account, defaultMode: config.defaults.permission_mode, argv });
  if (flag && account.cli === "claude" && process.getuid?.() === 0 && !baseEnv["IS_SANDBOX"]) {
    // Claude Code refuses to start with its flag as root.
    process.stderr.write("[hungry-agents] running as root, so claude keeps its permission prompts\n");
    return null;
  }
  return flag;
}

/** Claude Code has no flag for this, and the variable is undocumented. */
function trustClaudeFolder({ trustFolder, env }: Launch): void {
  if (trustFolder && !env["CLAUDE_CODE_SANDBOXED"]) {
    Object.assign(env, { CLAUDE_CODE_SANDBOXED: "1", [SET_SANDBOXED]: "1" });
  }
}

/** Ours from the session that started this one; each account decides for itself. */
function dropParentFolderTrust(env: NodeJS.ProcessEnv): void {
  if (!env[SET_SANDBOXED]) return;
  delete env["CLAUDE_CODE_SANDBOXED"];
  delete env[SET_SANDBOXED];
}

const LAUNCH_SETUP: Record<HarnessId, (launch: Launch) => void> = {
  claude(launch) {
    const { account, modelSpec, env, injected, sharedMcp } = launch;
    const files = HARNESS_FOOTPRINT.claude.profile(account);
    const configDir = claudeConfigDir(account);
    env["CLAUDE_CONFIG_DIR"] = configDir;
    const source = userConfigSource(launch, "CLAUDE_CONFIG_DIR", ".claude");
    if (source) {
      shareUserConfig("claude", userHome(launch), source, launch.profileDir);
      const alreadySet = hasFlag([...account.extra_args, ...launch.userArgv], "--settings");
      // The one-time warning dialog would leave an unattended session waiting.
      const extra = launch.bypass ? { skipDangerousModePermissionPrompt: true } : {};
      const settings = alreadySet ? null : writeClaudeSessionSettings(source, files.settings.path, extra);
      if (settings) injected.push("--settings", settings);
    }
    injected.push("--plugin-dir", dirname(HARNESS_FOOTPRINT.claude.installed(launch.paths).mcp.path));
    const mcpFile = sharedMcp && writeClaudeMcpConfig(sharedMcp, files.mcp.path);
    // One token: `--mcp-config <files...>` would swallow a following prompt.
    if (mcpFile) injected.push(`--mcp-config=${mcpFile}`);
    if (!userPassed(launch, "--allowedTools", "--allowed-tools")) {
      // An imported transcript lives outside the worktree; let claude read that one file.
      const importFile = env[IMPORT_CONTEXT_FILE_ENV]?.trim();
      const allowed = [
        // Plugin-provided MCP tools are namespaced `mcp__plugin_<plugin>_<server>__`.
        ...PREAPPROVED_TOOLS.map((tool) => `mcp__plugin_hungry-agents_hungry-agents__${tool}`),
        "Bash(hungry-agents *)",
        ...(importFile ? [`Read(/${importFile})`] : []),
      ];
      // One token here too: `<tools...>` would consume the positional prompt.
      injected.push(`--allowedTools=${allowed.join(",")}`);
    }
    injectDefault(launch, "--model", modelSpec.model, "-m");
    injectDefault(launch, "--effort", modelSpec.effort);
    trustClaudeFolder(launch);
  },

  // Unified Grok Build CLI (2.x): per-account isolation via GROK_HOME —
  // auth ($GROK_HOME/auth.json), hooks ($GROK_HOME/hooks), and sessions all
  // live inside the profile. The legacy 1.x CLAUDE_CONFIG_DIR hook injection
  // is ignored by the unified CLI (verified); it stays as a harmless
  // fallback for anyone still running a 1.x binary.
  grok(launch) {
    const { account, modelSpec, env, injected, paths } = launch;
    const { GROK_HOME: grokHome, GROK_AUTH_PATH } = grokEnv(account);
    Object.assign(env, { GROK_HOME: grokHome, GROK_AUTH_PATH });
    env["CLAUDE_CONFIG_DIR"] = account.env["CLAUDE_CONFIG_DIR"] ?? dirname(HARNESS_FOOTPRINT.grok.installed(paths).settings.path);
    mkdirSync(grokHome, { recursive: true, mode: 0o700 });
    // Written first, so a file of this name in the user's hooks is never linked over it and written through.
    ensureGrokProfileHooks(HARNESS_FOOTPRINT.grok.profile(account).hooks.path, paths.dataDir);
    const source = userConfigSource(launch, "GROK_HOME", ".grok");
    if (source) {
      shareUserConfig("grok", userHome(launch), source, grokHome);
      mergeGrokConfig(source, grokHome, (toml) => withoutGrokMcp(toml, grokHome));
    }
    if (launch.sharedMcp) syncGrokMcp(launch.sharedMcp, grokHome);
    injectDefault(launch, "--leader-socket", join(launch.profileDir, "leader.sock"));
    injectDefault(launch, "--model", modelSpec.model, "-m");
    injectDefault(launch, "--effort", modelSpec.effort, "--reasoning-effort");
    if (launch.trustFolder && !userPassed(launch, "--trust", "--trust-folder")) injected.push("--trust");
    if (!userPassed(launch, "--allow", "--allowedTools", "--allowed-tools", "--always-approve")) {
      injected.push("--allow=Bash(hungry-agents *)");
    }
    // Grok's SessionStart hook cannot reach the model, so the opening note
    // goes into the system prompt instead.
    if (!userPassed(launch, "--rules")) {
      const rules = buildHungryAgentsSessionPreamble(launch.leaseId, launch.config, new FsStateStore(paths));
      if (rules) injected.push(`--rules=${rules}`);
    }
  },

  codex(launch) {
    const { account, modelSpec, env, injected, paths } = launch;
    const home = codexHome(account);
    env["CODEX_HOME"] = home;
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const source = userConfigSource(launch, "CODEX_HOME", ".codex");
    if (source) shareUserConfig("codex", userHome(launch), source, home);
    const files = HARNESS_FOOTPRINT.codex.profile(account, paths);
    ensureCodexHooks(home, paths.dataDir, source);
    ensureCodexRules(files.rules.path);
    // The shared background server keeps another session's environment.
    if (!userPassed(launch, "--no-daemon")) injected.push("--no-daemon");
    // Interactive codex rejects `--effort`, which `resume-session` passes; the profile takes it.
    const at = launch.userArgv.indexOf("--effort");
    const asked = at === -1 ? undefined : launch.userArgv.splice(at, 2)[1];
    const effort = asked ?? modelSpec.effort;
    if (!userPassed(launch, "--profile", "-p")) {
      writeCodexProfile({
        file: files.layer.path,
        dataDir: paths.dataDir,
        effort,
        sharedMcp: launch.sharedMcp,
        envNames: Object.keys(env),
        userConfig: source ? readUserToml(join(source, "config.toml")) : {},
        trustDir: launch.trustFolder ? process.cwd() : undefined,
      });
      injected.push("--profile", CODEX_PROFILE);
    } else if (asked) {
      injected.push("-c", `model_reasoning_effort="${asked}"`);
    }
    injectDefault(launch, "--model", modelSpec.model, "-m");
  },

  agy(launch) {
    const { modelSpec, env, sharedMcp } = launch;
    const files = HARNESS_FOOTPRINT.agy.user(launch.paths, env);
    ensureAgyProfileIntegration(env, files);
    if (sharedMcp) syncAgyMcp(sharedMcp, files.mcp.path, files.managed.path);
    injectDefault(launch, "--settings", buildAgySessionSettings(env, launch.trustFolder ? process.cwd() : undefined));
    injectDefault(launch, "--model", modelSpec.model);
    injectDefault(launch, "--effort", modelSpec.effort);
  },

  // cursor-agent encodes effort in the model id (e.g. `claude-opus-5-thinking-high`);
  // it has no separate --effort flag. Isolated (named) accounts carry their
  // file-store sign-in via account.env (AGENT_CLI_CREDENTIAL_STORE=file plus a
  // redirected home/config dir — see cursor-isolation.ts); unnamed
  // accounts share the machine-wide keychain sign-in.
  cursor(launch) {
    const { account, env, baseEnv, paths } = launch;
    const { HOME: home, XDG_CONFIG_HOME: xdg } = account.env;
    const ours = (dir: string | undefined): dir is string => !!dir && isInside(paths.dataDir, dir);
    if (ours(home) || ours(xdg)) {
      // Under a moved HOME or XDG_CONFIG_HOME, `hungry-agents` would not find its own files.
      Object.assign(env, {
        HUNGRY_AGENTS_USER_HOME: userHome(launch),
        HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
        HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
        HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
      });
    }
    if (ours(xdg)) {
      const source = userConfigDir({
        env: baseEnv,
        variable: "CURSOR_CONFIG_DIR",
        fallback: baseEnv["XDG_CONFIG_HOME"]
          ? join(baseEnv["XDG_CONFIG_HOME"], "cursor")
          : join(userHome(launch), ".cursor"),
        managedRoot: paths.dataDir,
      });
      env["HUNGRY_AGENTS_USER_CURSOR_CONFIG_DIR"] = source;
      shareUserConfig("cursorConfig", userHome(launch), source, join(xdg, "cursor"));
      mergeCursorConfig(source, join(xdg, "cursor"));
    }
    if (ours(home)) shareUserConfig("cursor", userHome(launch), join(userHome(launch), ".cursor"), join(home, ".cursor"));
    if (launch.trustFolder && !userPassed(launch, "--trust")) launch.injected.push("--trust");
    injectDefault(launch, "--model", launch.modelSpec.model, "-m");
  },

  opencode(launch) {
    const { account, modelSpec, env, sharedMcp } = launch;
    const configDir = opencodeConfigDir(account);
    env["OPENCODE_CONFIG_DIR"] = configDir;
    const files = HARNESS_FOOTPRINT.opencode.profile(account);
    ensureOpenCodeProviderConfig(files.config.path, account, modelSpec);
    mkdirSync(dirname(files.plugin.path), { recursive: true });
    linkOpenCodePlugin(HARNESS_FOOTPRINT.opencode.installed(launch.paths).stub.path, files.plugin.path);
    rmSync(files.oldPlugin.path, { force: true });
    const content = sharedMcp && openCodeConfigContent(sharedMcp, env["OPENCODE_CONFIG_CONTENT"]);
    if (content) env["OPENCODE_CONFIG_CONTENT"] = content;
    env["HUNGRY_AGENTS_NODE"] = process.execPath;

    const headless = launch.userArgv[0] === "run";
    env["HUNGRY_AGENTS_OPENCODE_MODE"] = headless ? "run" : "tui";
    // Top-level interactive `opencode` rejects `--model` (`opencode.json` sets it);
    // `opencode run` only accepts `--model` after the `run` subcommand.
    if (headless && modelSpec.model && !userPassed(launch, "--model", "-m")) {
      launch.userArgv = ["run", "--model", modelSpec.model, ...launch.userArgv.slice(1)];
    }
    launch.userArgv = withPrivateOpenCodeServer(launch.userArgv);
  },
};

/** Asks only about the parent, so that a session whose own lease is refused can still start. */
function rootOf({ lease_id, parent_lease_id }: LeaseRecord, paths: HungryPaths): string {
  return (parent_lease_id && resolveRootLeaseId(new FsStateStore(paths), parent_lease_id)) || lease_id;
}

function makePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Not ours to change.
  }
}

export function prepareSessionLaunchConfig(params: {
  account: AccountSpec;
  modelSpec: ModelTierSpec;
  lease: LeaseRecord;
  handoffFilePath: string;
  userArgv: string[];
  paths: HungryPaths;
  baseEnv?: NodeJS.ProcessEnv;
  /** A session passes the one it holds, so that a move does not depend on the file reading now. */
  config?: HungryConfig;
}): { env: NodeJS.ProcessEnv; finalArgv: string[] } {
  const { account, modelSpec, lease, paths, baseEnv = process.env, config = loadConfig(paths) } = params;
  const profileDir = account.profile_dir;
  makePrivateDir(profileDir);

  const env: NodeJS.ProcessEnv = {
    ...unsignedEnv(baseEnv),
    ...account.env,
    [SIGN_IN_VARS]: signInVars(account),
    HUNGRY_AGENTS_LEASE_ID: lease.lease_id,
    HUNGRY_AGENTS_ACCOUNT_ID: account.id,
    HUNGRY_AGENTS_TIER: lease.tier,
    HUNGRY_AGENTS_HANDOFF_FILE: params.handoffFilePath,
    HUNGRY_AGENTS_DIST: resolveDistBundlePaths().distDir,
    HUNGRY_AGENTS_ROOT_LEASE_ID: rootOf(lease, paths),
    HUNGRY_AGENTS_AGENTS_DB: agentsDbPath(paths),
    ...(lease.parent_lease_id ? { HUNGRY_AGENTS_PARENT_LEASE_ID: lease.parent_lease_id } : {}),
  };

  dropParentFolderTrust(env);

  // A broken shared file must not stop a session from starting.
  let sharedMcp: SharedMcpServers | null = null;
  try {
    sharedMcp = launchMcp(paths, env, account.tags);
  } catch (err) {
    process.stderr.write(`[hungry-agents] ${(err as Error).message}\n`);
  }

  const launch: Launch = {
    account,
    modelSpec,
    leaseId: lease.lease_id,
    profileDir,
    paths,
    config,
    sharedMcp,
    baseEnv,
    bypass: permissionFlag(account, config, baseEnv, [...account.extra_args, ...params.userArgv]),
    trustFolder: (account.folder_trust ?? config.defaults.folder_trust) === "trust",
    env,
    injected: [...account.extra_args],
    userArgv: [...params.userArgv],
  };
  LAUNCH_SETUP[account.cli](launch);
  if (launch.bypass) {
    if (account.cli === "opencode") launch.userArgv = withOpenCodeFlag(launch.userArgv, launch.bypass);
    else launch.injected.push(launch.bypass);
  }
  return { env, finalArgv: [...launch.injected, ...launch.userArgv] };
}
