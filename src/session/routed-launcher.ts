import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { HungryPaths } from "../paths.js";
import { emitScopeWarning } from "../project/scope.js";
import { selectAccountWithAccess } from "../scheduler/engine.js";
import { ensureFreshProbesForRouting, ROUTING_PROBE_MIN_INTERVAL_SEC } from "../scheduler/probe-refresh.js";
import { resolveDistBundlePaths } from "../launch/harness-artifacts.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { CapabilityTier, HarnessId, HungryConfig, RoutingResult } from "../types.js";
import { prepareSessionLaunch, type SessionLaunchRequest } from "./launch-request.js";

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

/** Runs a session in this terminal until it ends. */
export function runSessionSync(req: SessionLaunchRequest): { status: number | null; leaseId: string | null } {
  const bundles = resolveDistBundlePaths();
  const { argv, env, leaseOutFile, cleanup } = prepareSessionLaunch(bundles, req);
  try {
    const { status } = spawnSync(bundles.nodeExecPath, argv, { stdio: "inherit", env });
    return { status, leaseId: takeLeaseId(leaseOutFile) };
  } finally {
    cleanup();
  }
}
