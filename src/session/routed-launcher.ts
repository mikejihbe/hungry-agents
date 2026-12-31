import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { HungryPaths } from "../paths.js";
import { emitScopeWarning } from "../project/scope.js";
import { selectAccountWithAccess } from "../scheduler/engine.js";
import { ensureFreshProbesForRouting, ROUTING_PROBE_MIN_INTERVAL_SEC } from "../scheduler/probe-refresh.js";
import { type DistBundlePaths, resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { CandidateEvaluation, CapabilityTier, HarnessId, HungryConfig, RoutingResult } from "../types.js";

/** Refreshes stale meters, then picks an account to launch a session on. */
export async function routeWorkForTier(
  config: HungryConfig,
  store: FsStateStore,
  paths: HungryPaths,
  opts: { tier: CapabilityTier; cli?: HarnessId | undefined; worktreePath?: string | undefined; emitScope?: boolean; keepModel?: HarnessId | true | undefined },
): Promise<RoutingResult> {
  const { tier, cli, worktreePath = process.cwd() } = opts;
  // A launch takes no reading older than one a provider may be asked to replace.
  const maxAgeSec = Math.min(ROUTING_PROBE_MIN_INTERVAL_SEC, config.defaults.max_probe_staleness_sec);
  await ensureFreshProbesForRouting(config, store, paths, { cli, maxAgeSec });
  const routing = await selectAccountWithAccess(config, store, { tier, cli, worktreePath, keepModel: opts.keepModel });
  if (opts.emitScope !== false) {
    emitScopeWarning((line) => process.stderr.write(line), routing.scope_warning);
  }
  return routing;
}

/** Where a launched session writes its lease id, so that the launcher learns it. */
export function newLeaseOutFilePath(prefix = "ha-lease"): string {
  return join(tmpdir(), `${prefix}-${process.pid}-${randomUUID().slice(0, 8)}.txt`);
}

function takeLeaseId(leaseOutFile: string): string | null {
  if (!existsSync(leaseOutFile)) return null;
  const id = readFileSync(leaseOutFile, "utf8").trim();
  rmSync(leaseOutFile, { force: true });
  return id || null;
}

export async function waitForLeaseOutFile(leaseOutFile: string, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // The session creates the file before it fills it, so an empty one is still on its way.
    if (existsSync(leaseOutFile) && readFileSync(leaseOutFile, "utf8").trim()) break;
    await delay(50);
  }
  return takeLeaseId(leaseOutFile);
}

export interface SessionLaunchRequest {
  cli: HarnessId;
  accountId: string;
  tier: CapabilityTier;
  modelChoice?: Pick<CandidateEvaluation, "model_tier" | "model_spec">;
  cliArgs: string[];
  resumeLeaseId?: string | null | undefined;
  parentLeaseId?: string | null | undefined;
  /** Injected via SessionStart hook; avoids huge argv on interactive resume. */
  importContextFile?: string | null | undefined;
  leaseOutFile?: string;
  attachAsChild?: boolean | undefined;
  /** Most times the session may move to another account. */
  maxRollovers?: number | undefined;
  /** Name the session carried over, for one that continues an earlier one. */
  sessionName?: string | undefined;
}

function routedModelEnv({ modelChoice, tier }: SessionLaunchRequest): NodeJS.ProcessEnv {
  return {
    HUNGRY_AGENTS_MODEL_TIER: modelChoice && (modelChoice.model_tier ?? tier),
    HUNGRY_AGENTS_MODEL_ID: modelChoice?.model_spec.model,
  };
}

export function buildSessionLaunchEnv(req: SessionLaunchRequest): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...routedModelEnv(req),
    HUNGRY_AGENTS_FORCE_ACCOUNT: req.accountId,
    HUNGRY_AGENTS_TIER: req.tier,
    HUNGRY_AGENTS_LEASE_OUT_FILE: req.leaseOutFile ?? newLeaseOutFilePath(),
  };
  if (req.resumeLeaseId) env["HUNGRY_AGENTS_RESUME_LEASE"] = req.resumeLeaseId;
  else delete env["HUNGRY_AGENTS_RESUME_LEASE"];
  // A resumed session keeps its own parent, not the one of the shell resuming it.
  if (req.resumeLeaseId) delete env["HUNGRY_AGENTS_PARENT_LEASE_ID"];
  if (req.parentLeaseId) env["HUNGRY_AGENTS_PARENT_LEASE_ID"] = req.parentLeaseId;
  if (req.attachAsChild) env["HUNGRY_AGENTS_ATTACH_CHILD"] = "1";
  if (req.importContextFile?.trim()) env["HUNGRY_AGENTS_IMPORT_CONTEXT_FILE"] = req.importContextFile.trim();
  if (req.maxRollovers !== undefined) env["HUNGRY_AGENTS_MAX_ROLLOVERS"] = String(req.maxRollovers);
  if (req.sessionName) env["HUNGRY_AGENTS_SESSION_NAME"] = req.sessionName;
  return env;
}

export function buildSessionNodeArgv(bundles: DistBundlePaths, cli: HarnessId, cliArgs: string[]): string[] {
  return [bundles.sessionMjs, "--cli", cli, "--", ...cliArgs];
}

/** Runs a session in this terminal until it ends. */
export function runSessionSync(req: SessionLaunchRequest): { status: number | null; leaseId: string | null } {
  const bundles = resolveDistBundlePaths();
  const leaseOutFile = newLeaseOutFilePath();
  const { status } = spawnSync(bundles.nodeExecPath, buildSessionNodeArgv(bundles, req.cli, req.cliArgs), {
    stdio: "inherit",
    env: buildSessionLaunchEnv({ ...req, leaseOutFile }),
  });
  return { status, leaseId: takeLeaseId(leaseOutFile) };
}
