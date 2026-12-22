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
import { runSmokeCommand } from "./smoke.js";
import { claudeProfileCredentialsChanged, runInteractiveLogin, snapshotClaudeProfileCredentials } from "../interactive-login.js";
import { runInstall, runUninstall } from "../installer.js";
import { parseCliFlag, parseTierFlag } from "../flags.js";
import { runSupervisorMain } from "../../orchestration/supervisor.js";
import { formatHours, isCursorAgentAuthenticated, parseBoolValue, parseMaxOverageUsd, pct } from "../help.js";

export async function tryMaintCommands(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
if (subcmd === "smoke") {
  await runSmokeCommand(paths, rawArgv);
  return true;
}

if (subcmd === "doctor") {
  const { values } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      json: { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      "live-spawn": { type: "boolean", default: false },
      harness: { type: "string" },
      backend: { type: "string" },
      strict: { type: "boolean", default: false },
    },
  });
  if (values.smoke === true) {
    await runSmokeCommand(paths, [
      "smoke",
      ...(values.live ? ["--live"] : []),
      ...(values["live-spawn"] ? ["--live-spawn"] : []),
      ...(values.json ? ["--json"] : []),
      ...(values.strict ? ["--strict"] : []),
      ...(typeof values.harness === "string"
        ? ["--harness", values.harness]
        : []),
      ...(typeof values.backend === "string"
        ? ["--backend", values.backend]
        : []),
    ]);
    return true;
  }
  const res = runDoctor(paths);
  if (values.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  } else {
    for (const c of res.checks) {
      const tag =
        c.status === "pass"
          ? "[PASS]"
          : c.status === "warn"
            ? "[WARN]"
            : "[FAIL]";
      process.stdout.write(`${tag} ${c.name.padEnd(22)} ${c.detail}\n`);
    }
  }
  if (!res.ok) process.exitCode = 1;
  return true;
}

if (subcmd === "supervise") {
  const { values } = parseArgs({
    args: rawArgv.slice(1),
    options: { "root-lease": { type: "string" } },
  });
  const root = values["root-lease"];
  if (typeof root !== "string") {
    throw new Error(`supervise requires --root-lease <lease-id>`);
  }
  runSupervisorMain(paths, root);
  return true;
}
  return false;
}
