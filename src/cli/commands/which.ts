import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { probeAndRecordAccounts } from "../../collectors/index.js";
import {
  applyAutoDiscoveryToAccount,
  buildDefaultAccountSpec,
  buildDefaultWindowSpec,
  parseDurationHours,
  parseFlexibleFraction,
  resolveAccountLookup,
} from "../../config/mutate.js";
import { loadConfig, saveConfig, writeEmptyConfigIfMissing } from "../../config/schema.js";
import { detectOpenCodeEndpoint, OpenCodeEndpoint } from "../../config/opencode-endpoint.js";
import { normalizePathForComparison, resolveHungryPaths, toSafeFileSlug, HungryPaths } from "../../paths.js";
import { evaluateAccountWindows, selectAccount } from "../../scheduler/engine.js";
import { ensureOpenCodeProviderConfig, prepareSessionLaunchConfig } from "../../shims/profile-setup.js";
import { resolveUpstreamBinary } from "../../shims/resolve-binary.js";
import { FsStateStore } from "../../state/fs-store.js";
import {
  CAPABILITY_TIERS, CapabilityTier, HARNESS_BINARY_NAMES, HARNESS_IDS, HarnessId,
  LeaseRecord, ModelTierSpec, TierRole, WindowKind, WindowPacing,
} from "../../types.js";
import { normalizeOriginUrl } from "../../project/origin.js";
import { REPO_SCOPE_FILENAME, resolveProjectScope, writeRepoScopeTags } from "../../project/resolve.js";
import { emitScopeWarning, isUntaggedProjectPolicy, parseTagList } from "../../project/scope.js";
import { loadOverageLedger } from "../../overage/ledger.js";
import { accountMaxOverageUsd } from "../../overage/account.js";
import { runDispatch } from "../dispatch.js";
import { ensureFreshProbesForRouting } from "../../scheduler/probe-refresh.js";
import { runDoctor } from "../doctor.js";
import { claudeProfileCredentialsChanged, runInteractiveLogin, snapshotClaudeProfileCredentials } from "../interactive-login.js";
import { runInstall, runUninstall } from "../installer.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { runSupervisorMain } from "../../orchestration/supervisor.js";
import { formatHours, isCursorAgentAuthenticated, parseBoolValue, parseMaxOverageUsd, pct } from "../help.js";

export async function tryWhichCommand(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
if (subcmd === "which") {
  const { values, positionals } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      tier: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const cli = parseCliFlag(positionals[0]);
  if (!cli) {
    throw new Error(
      `Usage: hungry-agents which <claude|grok|agy|cursor|opencode> [--tier <tier>]`,
    );
  }
  const config = loadConfig(paths);
  const tier = parseTierFlag(values.tier, config.defaults.default_tier);
  const store = new FsStateStore(paths);
  await ensureFreshProbesForRouting(config, store, paths, { cli });
  const routing = selectAccount(config, store, {
    cli,
    tier,
    worktreePath: process.cwd(),
  });

  const realBin = resolveUpstreamBinary(
    HARNESS_BINARY_NAMES[cli],
    paths.shimsDir,
  );
  const shimFile = join(
    paths.shimsDir,
    process.platform === "win32"
      ? `${HARNESS_BINARY_NAMES[cli]}.cmd`
      : HARNESS_BINARY_NAMES[cli],
  );
  const shimActiveOnPath = (process.env.PATH ?? "")
    .split(delimiter)
    .some(
      (d) =>
        normalizePathForComparison(d) ===
        normalizePathForComparison(paths.shimsDir),
    );

  let previewArgs: string[] = [];
  let previewEnv: Record<string, string | undefined> = {};
  if (routing.chosen) {
    const acct = config.accounts.find(
      (a) => a.id === routing.chosen!.account_id,
    )!;
    const dummyLease: LeaseRecord = {
      lease_id: "dry-run-lease",
      parent_lease_id: null,
      account_id: acct.id,
      cli,
      tier,
      model_id: routing.chosen.model_spec.model ?? null,
      pid: process.pid,
      host: "local",
      worktree_path: process.cwd(),
      state: "ACTIVE" as const,
      grace_remaining: config.defaults.wrap_up_grace_calls,
      started_at_ms: Date.now(),
      heartbeat_at_ms: Date.now(),
      ended_at_ms: null,
      exit_code: null,
      estimated_cached_tokens: 0,
      handoff_path: null,
      handoff_claimed_by: null,
      billed_message_ids: [],
      turns: [],
    };
    const launch = prepareSessionLaunchConfig({
      account: acct,
      modelSpec: routing.chosen.model_spec,
      lease: dummyLease,
      handoffFilePath: store.handoffFilePath(dummyLease.lease_id),
      userArgv: [],
      paths,
      baseEnv: {},
    });
    previewArgs = launch.finalArgv;
    previewEnv = launch.env;
  }

  const report = {
    cli,
    tier,
    shim_path: existsSync(shimFile) ? shimFile : null,
    shim_active_on_path: shimActiveOnPath,
    selected_account: routing.chosen?.account_id ?? null,
    injected_env: previewEnv,
    injected_args: previewArgs,
    upstream_binary: realBin,
  };

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return true;
  }

  process.stdout.write(
    `CLI resolution for "${cli}" (tier=${tier}):\n` +
      `  1. Shim:      ${report.shim_path ?? "(not installed)"} (${shimActiveOnPath ? "active on PATH" : "NOT on PATH"})\n` +
      `  2. Account:   ${report.selected_account ?? "NONE (passthrough if 0 accounts registered)"}\n` +
      `  3. Env:       ${JSON.stringify(report.injected_env)}\n` +
      `  4. Args:      ${report.injected_args.join(" ") || "(none)"}\n` +
      `  5. Real bin:  ${report.upstream_binary ?? "NOT FOUND"}\n`,
  );
  return true;
}

  return false;
}
