import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HungryConfig } from "../types.js";
import { HungryPaths } from "../paths.js";
import { emitScopeWarning } from "../project/scope.js";
import { selectAccount } from "../scheduler/engine.js";
import {
  ensureFreshProbesForRouting,
  ROUTING_PROBE_MIN_INTERVAL_SEC,
} from "../scheduler/probe-refresh.js";
import { DistBundlePaths } from "../shims/harness-artifacts.js";
import { FsStateStore } from "../state/fs-store.js";
import { CapabilityTier, HarnessId } from "../types.js";
import {
  buildHeadlessOrPromptArgs,
  buildInteractiveArgs,
} from "../harness/argv.js";

export function buildEffectivePromptWithLeaseHandoff(
  basePrompt: string,
  handoffFilePath: string | null,
): string {
  if (!handoffFilePath || !existsSync(handoffFilePath)) {
    return basePrompt;
  }
  const handoffBody = readFileSync(handoffFilePath, "utf8").trim();
  return `${basePrompt}\n\n---\n## Prior Quota-Rollover Handoff (\`${handoffFilePath}\`)\n\n${handoffBody}\n`;
}

export function newLeaseOutFilePath(prefix = "ha-lease"): string {
  return join(tmpdir(), `${prefix}-${process.pid}-${randomUUID().slice(0, 8)}.txt`);
}

export async function waitForLeaseOutFile(
  leaseOutFile: string,
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(leaseOutFile)) {
      const id = readFileSync(leaseOutFile, "utf8").trim();
      rmSync(leaseOutFile, { force: true });
      return id || null;
    }
    await delay(50);
  }
  return null;
}

export interface RouteWorkOptions {
  tier: CapabilityTier;
  cli?: HarnessId;
  worktreePath?: string;
  emitScope?: boolean;
}

export async function routeWorkForTier(
  config: HungryConfig,
  store: FsStateStore,
  paths: HungryPaths,
  opts: RouteWorkOptions,
) {
  await ensureFreshProbesForRouting(config, store, paths, {
    cli: opts.cli,
    // Launching a session needs a tighter reading than the general staleness cap.
    maxAgeSec: Math.min(
      ROUTING_PROBE_MIN_INTERVAL_SEC,
      config.defaults.max_probe_staleness_sec,
    ),
  });
  const routing = selectAccount(config, store, {
    tier: opts.tier,
    cli: opts.cli,
    worktreePath: opts.worktreePath ?? process.cwd(),
  });
  if (opts.emitScope !== false) {
    emitScopeWarning((line) => process.stderr.write(line), routing.scope_warning);
  }
  return routing;
}

export function buildHarnessArgv(
  cli: HarnessId,
  opts: {
    interactive: boolean;
    prompt: string;
    extraArgs?: string[];
  },
): string[] {
  if (opts.interactive) {
    return buildInteractiveArgs(cli, opts.prompt);
  }
  return buildHeadlessOrPromptArgs(cli, opts.prompt, opts.extraArgs ?? []);
}

export interface ShimLaunchRequest {
  bundles: DistBundlePaths;
  cli: HarnessId;
  accountId: string;
  tier: CapabilityTier;
  cliArgs: string[];
  resumeLeaseId?: string | null;
  parentLeaseId?: string | null;
  /** Injected via SessionStart hook; avoids huge argv on interactive resume. */
  importContextFile?: string | null;
  leaseOutFile?: string;
  shimDepth?: number;
  attachAsChild?: boolean;
  /** Most times the shim may move the session to another account. */
  maxRollovers?: number;
}

export function buildShimLaunchEnv(req: ShimLaunchRequest): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HUNGRY_AGENTS_FORCE_ACCOUNT: req.accountId,
    HUNGRY_AGENTS_TIER: req.tier,
    HUNGRY_AGENTS_LEASE_OUT_FILE:
      req.leaseOutFile ?? newLeaseOutFilePath(),
    HUNGRY_AGENTS_SHIM_DEPTH: String(req.shimDepth ?? 0),
  };
  if (req.resumeLeaseId) {
    env.HUNGRY_AGENTS_RESUME_LEASE = req.resumeLeaseId;
  }
  if (req.parentLeaseId) {
    env.HUNGRY_AGENTS_PARENT_LEASE_ID = req.parentLeaseId;
    delete env.HUNGRY_AGENTS_RESUME_LEASE;
  }
  if (req.attachAsChild) {
    env.HUNGRY_AGENTS_ATTACH_CHILD = "1";
  }
  if (req.importContextFile?.trim()) {
    env.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE = req.importContextFile.trim();
  }
  if (req.maxRollovers !== undefined) {
    env.HUNGRY_AGENTS_MAX_ROLLOVERS = String(req.maxRollovers);
  }
  return env;
}

export function buildShimNodeArgv(
  bundles: DistBundlePaths,
  cli: HarnessId,
  cliArgs: string[],
): string[] {
  return [bundles.shimMjs, "--shim-cli", cli, "--", ...cliArgs];
}

export function runShimSessionSync(
  bundles: DistBundlePaths,
  req: ShimLaunchRequest,
): { status: number | null; leaseOutFile: string } {
  const leaseOutFile =
    req.leaseOutFile ?? newLeaseOutFilePath();
  const env = buildShimLaunchEnv({ ...req, leaseOutFile });
  const res = spawnSync(
    bundles.nodeExecPath,
    buildShimNodeArgv(bundles, req.cli, req.cliArgs),
    { stdio: "inherit", env },
  );
  return { status: res.status, leaseOutFile };
}

export function readSpawnedLeaseId(
  store: FsStateStore,
  leaseOutFile: string,
): string | null {
  if (existsSync(leaseOutFile)) {
    const id = readFileSync(leaseOutFile, "utf8").trim() || null;
    rmSync(leaseOutFile, { force: true });
    return id;
  }
  return null;
}