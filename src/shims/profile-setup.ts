import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { symlinkSync } from "node:fs";
import { HungryPaths, toSafeFileSlug } from "../paths.js";
import {
  DistBundlePaths,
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
import { agentsDbPath } from "../orchestration/db.js";
import { resolveRootLeaseId } from "../orchestration/root-lease.js";
import { FsStateStore } from "../state/fs-store.js";
import { AccountSpec, LeaseRecord, ModelTierSpec } from "../types.js";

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
    env.GROK_AUTH_PATH =
      env.GROK_AUTH_PATH ?? join(profileDir, "auth.json");
    env.CLAUDE_CONFIG_DIR = artifacts.grokCompatConfigDir;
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
    // it has no separate --effort flag. Sign-in is global (OS keychain), not per profile.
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
    symlinkOpenCodePlugin(
      artifacts.opencodePluginStub,
      join(pluginsFolder, "hungry-agents.mjs"),
    );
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
