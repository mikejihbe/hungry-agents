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

export async function tryAccountCommands(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
if (subcmd === "account") {
  const action = rawArgv[1];
  const config = loadConfig(paths);

  if (action === "set") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(2),
      options: {
        enable: { type: "boolean", default: false },
        disable: { type: "boolean", default: false },
        "no-overage": { type: "boolean", default: false },
        "allow-overage": { type: "boolean", default: false },
        "max-overage": { type: "string" },
        "hard-limit": { type: "string" },
        target: { type: "string" },
        burst: { type: "string" },
        concurrency: { type: "string" },
        url: { type: "string" },
        tags: { type: "string" },
      },
      allowPositionals: true,
    });
    const acctQuery = positionals[0];
    if (!acctQuery) {
      throw new Error(
        `Usage: hungry-agents account set <account> [--tags work,personal] [options]`,
      );
    }
    const acct = resolveAccountLookup(config.accounts, acctQuery);
    if (!acct) throw new Error(`Account "${acctQuery}" not found`);

    if (values.enable) acct.enabled = true;
    if (values.disable) acct.enabled = false;
    if (values["no-overage"]) acct.included_only = true;
    if (values["allow-overage"]) acct.included_only = false;
    if (values["max-overage"] !== undefined) {
      if (values["no-overage"]) {
        throw new Error(
          `Cannot pass both --no-overage and --max-overage; --max-overage 0 means included-quota-only`,
        );
      }
      const usd = parseMaxOverageUsd(values["max-overage"]);
      acct.max_overage_usd = usd === 0 ? null : usd;
      acct.included_only = usd === 0;
    }
    if (values.concurrency !== undefined) {
      acct.max_concurrency = Number(values.concurrency);
    }
    if (typeof values.url === "string") {
      acct.collector_options.base_url = values.url;
    }
    if (values["hard-limit"] !== undefined) {
      const hl = parseFlexibleFraction(
        String(values["hard-limit"]),
        "--hard-limit",
      );
      for (const w of acct.windows) {
        w.hard_limit = hl;
        if (w.target > hl) w.target = hl;
      }
    }
    if (values.target !== undefined) {
      const tgt = parseFlexibleFraction(String(values.target), "--target");
      for (const w of acct.windows) {
        w.target = tgt;
      }
    }
    if (values.burst !== undefined) {
      const b = parseFlexibleFraction(String(values.burst), "--burst");
      for (const w of acct.windows) {
        if (w.pacing === "corridor") w.burst_allowance = b;
      }
    }
    if (values.tags !== undefined) {
      acct.tags = parseTagList(String(values.tags));
    }

    saveConfig(config, paths);
    process.stdout.write(`Updated account "${acct.id}".\n`);
    return true;
  }

  if (action === "window") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(2),
      options: {
        duration: { type: "string" },
        pacing: { type: "string" },
        target: { type: "string" },
        "hard-limit": { type: "string" },
        burst: { type: "string" },
        kind: { type: "string" },
        anchor: { type: "string" },
        rm: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const [acctQuery, winId] = positionals;
    if (!acctQuery || !winId) {
      throw new Error(
        `Usage: hungry-agents account window <account> <window-id> [--duration 5h|7d] [--pacing none|corridor] [--target 90%] [--hard-limit 90%] [--burst 15%] [--rm]`,
      );
    }
    const acct = resolveAccountLookup(config.accounts, acctQuery);
    if (!acct) throw new Error(`Account "${acctQuery}" not found`);

    if (values.rm) {
      acct.windows = acct.windows.filter((w) => w.id !== winId);
      saveConfig(config, paths);
      process.stdout.write(`Removed window "${winId}" from "${acct.id}".\n`);
      return true;
    }

    let win = acct.windows.find((w) => w.id === winId);
    if (!win) {
      const dur = values.duration
        ? parseDurationHours(String(values.duration), "--duration")
        : winId.includes("5h")
          ? 5
          : 168;
      win = buildDefaultWindowSpec(winId, dur, config.defaults.fuse_watermark);
      acct.windows.push(win);
    }

    if (values.duration !== undefined) {
      win.duration_hours = parseDurationHours(
        String(values.duration),
        "--duration",
      );
    }
    if (values.kind !== undefined) {
      win.kind = String(values.kind) as WindowKind;
    }
    if (values.anchor !== undefined) {
      win.anchor_iso = String(values.anchor);
    }
    if (values.pacing !== undefined) {
      win.pacing = String(values.pacing) as WindowPacing;
    }
    if (values["hard-limit"] !== undefined) {
      win.hard_limit = parseFlexibleFraction(
        String(values["hard-limit"]),
        "--hard-limit",
      );
    }
    if (values.target !== undefined) {
      win.target = parseFlexibleFraction(String(values.target), "--target");
    }
    if (values.burst !== undefined) {
      win.burst_allowance = parseFlexibleFraction(
        String(values.burst),
        "--burst",
      );
    }

    saveConfig(config, paths);
    process.stdout.write(
      `Configured window "${win.id}" on "${acct.id}" (duration=${win.duration_hours}h, pacing=${win.pacing}, target=${pct(win.target)}, hard_limit=${pct(win.hard_limit)}).\n`,
    );
    return true;
  }

  if (action === "model") {
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(2),
      options: {
        tier: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        role: { type: "string" },
        "turn-cost": { type: "string" },
        windows: { type: "string" },
        rm: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    const acctQuery = positionals[0];
    if (!acctQuery || !values.tier) {
      throw new Error(
        `Usage: hungry-agents account model <account> --tier <max|high|medium|low> [--model <id>] [--effort <lvl>] [--role primary|overflow] [--rm]`,
      );
    }
    const acct = resolveAccountLookup(config.accounts, acctQuery);
    if (!acct) throw new Error(`Account "${acctQuery}" not found`);
    const tier = parseTierFlag(values.tier, config.defaults.default_tier);

    if (values.rm) {
      delete acct.models[tier];
      saveConfig(config, paths);
      process.stdout.write(`Removed tier "${tier}" from "${acct.id}".\n`);
      return true;
    }

    const existing: ModelTierSpec = acct.models[tier] ?? {
      role: "primary",
      optimistic_turn_cost: 0.002,
    };
    if (values.model !== undefined) existing.model = String(values.model);
    if (values.effort !== undefined) {
      existing.effort = String(values.effort) as ModelTierSpec["effort"];
    }
    if (values.role !== undefined) {
      existing.role = String(values.role) as TierRole;
    }
    if (values["turn-cost"] !== undefined) {
      existing.optimistic_turn_cost = parseFlexibleFraction(
        String(values["turn-cost"]),
        "--turn-cost",
      );
    }
    if (values.windows !== undefined) {
      existing.windows = String(values.windows)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }

    acct.models[tier] = existing;
    saveConfig(config, paths);
    process.stdout.write(
      `Configured tier "${tier}" on "${acct.id}" (model=${existing.model ?? "(cli-default)"}, effort=${existing.effort ?? "(default)"}, role=${existing.role}).\n`,
    );
    return true;
  }

  throw new Error(
    `Unknown account subcommand "${action ?? ""}" (expected: set, window, model)`,
  );
}

  return false;
}
