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

export async function tryProjectCommands(
  subcmd: string,
  paths: HungryPaths,
  rawArgv: string[],
): Promise<boolean> {
if (subcmd === "project") {
  const action = rawArgv[1];
  const config = loadConfig(paths);

  if (action === "tags") {
    const tagsAction = rawArgv[2];
    const { values } = parseArgs({
      args: rawArgv.slice(3),
      options: { json: { type: "boolean", default: false } },
      allowPositionals: true,
    });
    const scope = resolveProjectScope(process.cwd(), config);

    if (tagsAction === "show") {
      if (values.json) {
        process.stdout.write(JSON.stringify(scope, null, 2) + "\n");
      } else {
        process.stdout.write(`Project scope (cwd=${scope.cwd}):\n`);
        process.stdout.write(
          `  git: ${scope.is_git_repo ? "yes" : "no"}  origin=${scope.origin_id ?? "(none)"}\n`,
        );
        process.stdout.write(
          `  tags: [${scope.tags.join(", ")}]  sources: [${scope.tag_sources.join(", ")}]\n`,
        );
      }
      return true;
    }

    if (tagsAction === "set") {
      const rawTags = rawArgv[3];
      if (rawTags === undefined) {
        throw new Error(
          `Usage: hungry-agents project tags set <work,personal,...>`,
        );
      }
      if (!scope.toplevel) {
        throw new Error(
          `Not inside a git repository — cannot write ${REPO_SCOPE_FILENAME}`,
        );
      }
      const path = writeRepoScopeTags(scope.toplevel, parseTagList(rawTags));
      process.stdout.write(`Wrote ${path}\n`);
      return true;
    }

    throw new Error(`Unknown project tags command "${tagsAction ?? ""}"`);
  }

  if (action === "origin") {
    const originAction = rawArgv[2];
    const { values, positionals } = parseArgs({
      args: rawArgv.slice(3),
      options: {
        tags: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });

    if (originAction === "list") {
      const payload = config.projects;
      if (values.json) {
        process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      } else {
        if (payload.length === 0) {
          process.stdout.write(`No global project origins configured.\n`);
        }
        for (const p of payload) {
          process.stdout.write(
            `  ${p.origin}  tags=[${p.tags.join(", ")}]\n`,
          );
        }
      }
      return true;
    }

    if (originAction === "set") {
      const rawOrigin = positionals[0] ?? rawArgv[3];
      if (!rawOrigin) {
        throw new Error(
          `Usage: hungry-agents project origin set <origin-url-or-id> --tags work,personal`,
        );
      }
      if (values.tags === undefined) {
        throw new Error(`project origin set requires --tags`);
      }
      const origin = normalizeOriginUrl(rawOrigin);
      if (!origin) {
        throw new Error(`Could not normalize origin "${rawOrigin}"`);
      }
      const tags = parseTagList(String(values.tags));
      const idx = config.projects.findIndex((p) => p.origin === origin);
      const entry = { origin, tags };
      if (idx >= 0) config.projects[idx] = entry;
      else config.projects.push(entry);
      saveConfig(config, paths);
      process.stdout.write(
        `Saved project origin ${origin} tags=[${tags.join(", ")}]\n`,
      );
      return true;
    }

    if (originAction === "rm") {
      const rawOrigin = positionals[0] ?? rawArgv[3];
      if (!rawOrigin) {
        throw new Error(`Usage: hungry-agents project origin rm <origin>`);
      }
      const origin = normalizeOriginUrl(rawOrigin) ?? rawOrigin.toLowerCase();
      const before = config.projects.length;
      config.projects = config.projects.filter((p) => p.origin !== origin);
      if (config.projects.length === before) {
        throw new Error(`No project origin "${origin}" in config`);
      }
      saveConfig(config, paths);
      process.stdout.write(`Removed project origin ${origin}\n`);
      return true;
    }

    throw new Error(`Unknown project origin command "${originAction ?? ""}"`);
  }

  throw new Error(
    `Usage: hungry-agents project tags <show|set> | project origin <list|set|rm>`,
  );
}

  return false;
}
