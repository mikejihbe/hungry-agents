import { isPermissionMode } from "../../harness/permissions.js";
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

export async function tryConfigCommands(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
if (subcmd === "config") {
  const action = rawArgv[1];
  if (!action || action === "show" || action === "dump" || action.startsWith("-")) {
    const config = loadConfig(paths);
    process.stdout.write(JSON.stringify({ paths, config }, null, 2) + "\n");
    return true;
  }

  if (action === "set") {
    const key = rawArgv[2];
    const val = rawArgv[3];
    if (!key || val === undefined) {
      throw new Error(`Usage: hungry-agents config set <key> <value>`);
    }
    const config = loadConfig(paths);
    const d = config.defaults;

    switch (key) {
      case "warn-at":
      case "warn_watermark":
        d.warn_watermark = parseFlexibleFraction(val, key);
        break;
      case "fuse-at":
      case "fuse_watermark":
        d.fuse_watermark = parseFlexibleFraction(val, key);
        break;
      case "abort-at":
      case "hard_abort_watermark":
        d.hard_abort_watermark = parseFlexibleFraction(val, key);
        break;
      case "grace-calls":
      case "wrap_up_grace_calls":
        d.wrap_up_grace_calls = Number(val);
        break;
      case "default-tier":
      case "default_tier":
        d.default_tier = parseTierFlag(val, d.default_tier);
        break;
      case "probe-interval":
      case "probe_interval_sec":
        d.probe_interval_sec = Number(val);
        break;
      case "max-staleness":
      case "max_probe_staleness_sec":
        d.max_probe_staleness_sec = Number(val);
        break;
      case "cache-ttl":
      case "cache_ttl_sec":
        d.cache_ttl_sec = Number(val);
        break;
      case "cache-bonus":
      case "max_cache_stickiness_bonus":
        d.max_cache_stickiness_bonus = Number(val);
        break;
      case "auto-discover-windows":
      case "auto_discover_windows":
        d.auto_discover_windows = parseBoolValue(val, key);
        break;
      case "allow-no-verify":
      case "allow_git_commit_no_verify":
        d.allow_git_commit_no_verify = parseBoolValue(val, key);
        break;
      case "permissions":
      case "permission_mode":
        if (!isPermissionMode(val)) {
          throw new Error(`${key} must be bypass or prompt`);
        }
        d.permission_mode = val;
        break;
      case "untagged-project-policy":
      case "untagged_project_policy":
        if (!isUntaggedProjectPolicy(val)) {
          throw new Error(
            `${key} must be untagged_accounts_only, allow_all, or deny`,
          );
        }
        d.untagged_project_policy = val;
        break;
      case "tagged-projects-require-tagged-accounts":
      case "tagged_projects_require_tagged_accounts":
        d.tagged_projects_require_tagged_accounts = parseBoolValue(val, key);
        break;
      default:
        throw new Error(
          `Unknown config key "${key}". Supported: warn-at, fuse-at, abort-at, grace-calls, default-tier, probe-interval, max-staleness, cache-ttl, cache-bonus, auto-discover-windows, allow-no-verify, untagged-project-policy, tagged-projects-require-tagged-accounts`,
        );
    }

    saveConfig(config, paths);
    process.stdout.write(`Updated defaults.${key} -> ${val}\n`);
    return true;
  }

  throw new Error(`Unknown config subcommand "${action}" (expected show or set)`);
}

  return false;
}
