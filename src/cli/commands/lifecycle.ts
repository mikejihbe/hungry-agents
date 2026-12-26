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
} from "../../config/mutate.js";
import { requireAccount } from "../errors.js";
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

export async function tryLifecycleCommands(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
if (subcmd === "init") {
  const { values } = parseArgs({
    args: rawArgv.slice(1),
    options: { force: { type: "boolean", default: false } },
  });
  const res = writeEmptyConfigIfMissing(paths, Boolean(values.force));
  new FsStateStore(paths);
  process.stdout.write(
    res.created
      ? `Initialized config at ${res.path} (add accounts with: hungry-agents login <cli> [name])\n`
      : `Config already exists at ${res.path}\n`,
  );
  return true;
}

if (subcmd === "install") {
  const { values } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      "no-modify-path": { type: "boolean", default: false },
      daemon: { type: "boolean", default: false },
      clis: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const clis =
    typeof values.clis === "string"
      ? (values.clis.split(",").map((s) => s.trim()) as HarnessId[])
      : undefined;
  if (clis) {
    for (const c of clis) {
      if (!HARNESS_IDS.includes(c)) {
        throw new Error(`Invalid CLI "${c}" in --clis`);
      }
    }
  }
  const manifest = runInstall(paths, {
    clis,
    modifyPath: !values["no-modify-path"],
    installDaemon: Boolean(values.daemon),
  });
  if (values.json) {
    process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
    return true;
  }
  process.stdout.write(
    `Installed hungry-agents:\n` +
      `  Config:      ${paths.configFile}\n` +
      `  State dir:   ${paths.stateDir}\n` +
      `  Shims dir:   ${manifest.shims_dir} (${manifest.shimmed_clis.join(", ")})\n` +
      `  Shell RCs:   ${manifest.modified_rc_files.join(", ") || "(skipped)"}\n` +
      `  Skill link:  ${manifest.skill_symlink ?? "(already present or skipped)"}\n` +
      `\nRegister accounts directly from the CLI:\n` +
      `  hungry-agents login claude work --no-overage\n` +
      `  hungry-agents login claude personal\n` +
      `  hungry-agents login grok work --no-overage\n` +
      `  hungry-agents login grok personal\n` +
      `  hungry-agents login agy\n` +
      `  hungry-agents login opencode studio --url http://mac-studio.local:11435\n` +
      `  hungry-agents login cursor work\n`,
  );
  return true;
}

if (subcmd === "uninstall") {
  const { values } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      "purge-state": { type: "boolean", default: false },
      "purge-profiles": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const dryRun = Boolean(values["dry-run"]);
  const res = runUninstall(paths, {
    purgeState: Boolean(values["purge-state"]),
    purgeProfiles: Boolean(values["purge-profiles"]),
    dryRun,
  });
  if (values.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return true;
  }
  process.stdout.write(dryRun ? `Dry run: nothing was changed.\n` : `Uninstalled hungry-agents.\n`);
  if (res.removed.length > 0) {
    process.stdout.write(
      `${dryRun ? "Would remove" : "Removed"}:\n${res.removed.map((r) => `  - ${r}`).join("\n")}\n`,
    );
  }
  if (res.preserved.length > 0) {
    process.stdout.write(
      `${dryRun ? "Would preserve" : "Preserved"} (use --purge-state / --purge-profiles to delete):\n${res.preserved.map((p) => `  - ${p}`).join("\n")}\n`,
    );
  }
  return true;
}

if (subcmd === "logout" || subcmd === "rm" || subcmd === "remove") {
  const { values, positionals } = parseArgs({
    args: rawArgv.slice(1),
    options: {
      purge: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const query = positionals[0];
  if (!query) {
    throw new Error(`Usage: hungry-agents logout <account-id> [--purge]`);
  }
  const config = loadConfig(paths);
  const target = requireAccount(config.accounts, query);
  if (values["dry-run"]) {
    const profile = values.purge && target.profile_dir && existsSync(target.profile_dir);
    process.stdout.write(
      `Dry run: nothing was changed.\nWould remove "${target.id}" from config and its stored quota readings.\n` +
        (profile
          ? `Would delete profile directory ${target.profile_dir}.\n`
          : values.purge
            ? `There is no profile directory to delete.\n`
            : `Would keep the sign-in at ${target.profile_dir} (pass --purge to delete it).\n`),
    );
    return true;
  }
  config.accounts = config.accounts.filter((a) => a.id !== target.id);
  saveConfig(config, paths);

  const quotaJson = join(paths.quotasDir, `${toSafeFileSlug(target.id)}.json`);
  rmSync(quotaJson, { force: true });

  if (values.purge && target.profile_dir && existsSync(target.profile_dir)) {
    rmSync(target.profile_dir, { recursive: true, force: true });
    process.stdout.write(
      `Removed "${target.id}" from config and purged profile directory ${target.profile_dir}.\n`,
    );
  } else {
    process.stdout.write(
      `Removed "${target.id}" from config (auth profile preserved at ${target.profile_dir}; pass --purge to delete).\n`,
    );
  }
  return true;
}

  return false;
}
