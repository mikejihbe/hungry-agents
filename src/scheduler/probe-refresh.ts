import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { probeAndRecordAccounts } from "../collectors/index.js";
import { refreshModelLists } from "../collectors/models.js";
import type { HungryPaths } from "../paths.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { AccountSpec, DefaultsConfig, HarnessId, HungryConfig } from "../types.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";
import { probeStampPath } from "./probe-stamp.js";

/**
 * A check answers for this long, whether it worked or not: more often gets us rate
 * limited. A wait for quota looks again at the same interval.
 */
export const ROUTING_PROBE_MIN_INTERVAL_SEC = 600;

/** True if any process asked the provider about this account that recently. */
function probeAttemptedWithin(paths: HungryPaths, accountId: string, seconds: number, nowMs: number): boolean {
  const stamp = statSync(probeStampPath(paths, accountId), { throwIfNoEntry: false });
  return stamp !== undefined && nowMs - stamp.mtimeMs < seconds * 1000;
}

/** True when a metered account's quota is missing, failed, or older than `maxAgeSec`. */
export function accountNeedsRoutingProbeRefresh(
  account: AccountSpec,
  defaults: DefaultsConfig,
  store: FsStateStore,
  nowMs: number,
  maxAgeSec: number = defaults.max_probe_staleness_sec,
): boolean {
  if (!account.enabled || account.collector === "manual") return false;
  if (store.getActiveAccountRateLimit(account.id, nowMs)) return false;
  if (account.windows.length === 0) {
    if (account.collector !== "local-http") return false;
    const health = store.getWindowQuote(account.id, "__health__");
    return health?.status !== "ok" || (nowMs - health.probed_at_ms) / 1000 > maxAgeSec;
  }
  const { rateLimit, windows } = evaluateAccountQuota(account, defaults, new StoreEvaluationContext(store), nowMs);
  // Its cooldown is over, so one probe can clear the rate limit and refresh the numbers.
  if (rateLimit) return true;
  return windows.some((w) => w.probe_status !== "ok" || (w.probe_age_sec ?? 0) > maxAgeSec);
}

/** Poll live usage for stale/missing meters, and reread old model lists, before scheduling a session. */
export async function ensureFreshProbesForRouting(
  config: HungryConfig,
  store: FsStateStore,
  paths: HungryPaths,
  options: { cli?: HarnessId | undefined; nowMs?: number; maxAgeSec?: number } = {},
): Promise<{ refreshed: string[]; failed: string[] }> {
  const { cli, nowMs = Date.now(), maxAgeSec = config.defaults.max_probe_staleness_sec } = options;
  const minGapSec = Math.min(maxAgeSec, ROUTING_PROBE_MIN_INTERVAL_SEC);
  const stale = config.accounts.filter((account) => {
    if ((cli && account.cli !== cli) || probeAttemptedWithin(paths, account.id, minGapSec, nowMs)) return false;
    try {
      return accountNeedsRoutingProbeRefresh(account, config.defaults, store, nowMs, maxAgeSec);
    } catch {
      // Its quota file is refused, so a probe could not store what it learns either.
      return false;
    }
  });
  const modelLists = refreshModelLists(config.accounts.filter((a) => !cli || a.cli === cli), paths);
  const outcome = { refreshed: [] as string[], failed: [] as string[] };
  const probed = await Promise.all(
    stale.map(async ({ id }) => {
      if (process.env["HUNGRY_AGENTS_QUIET"] !== "1") {
        process.stderr.write(
          `[hungry-agents] Refreshing quota for "${id}" before routing (stale or missing probe)...\n`,
        );
      }
      const { results } = await probeAndRecordAccounts(config, store, paths, id);
      return { id, ok: results[0]?.ok };
    }),
  );
  for (const { id, ok } of probed) (ok ? outcome.refreshed : outcome.failed).push(id);
  await modelLists;
  return outcome;
}

/** A working session whose account has a window above this is refreshed at least this often. */
const NEAR_LIMIT_UTILIZATION = 0.75;
const NEAR_LIMIT_PROBE_INTERVAL_SEC = 180;

/** How old a working session's reading may get, by its use with the estimate since that reading. */
function sessionProbeIntervalSec(account: AccountSpec, defaults: DefaultsConfig, store: FsStateStore, nowMs: number) {
  const { windows } = evaluateAccountQuota(account, defaults, new StoreEvaluationContext(store), nowMs);
  const nearLimit = windows.some((w) => w.effective_utilization > NEAR_LIMIT_UTILIZATION);
  return nearLimit ? Math.min(NEAR_LIMIT_PROBE_INTERVAL_SEC, defaults.probe_interval_sec) : defaults.probe_interval_sec;
}

/**
 * Refreshes a session's quota without blocking the hook that noticed it was stale:
 * starts a detached `probe`, so a later hook reads the new numbers.
 */
export function probeInBackgroundIfStale(
  config: HungryConfig,
  store: FsStateStore,
  leaseId: string,
  cliMjs: string,
  nowMs: number = Date.now(),
): boolean {
  const { paths } = store;
  const lease = store.getLease(leaseId);
  const account = config.accounts.find((a) => a.id === lease?.account_id);
  if (!account) return false;
  const { defaults } = config;
  if (probeAttemptedWithin(paths, account.id, 60, nowMs)) return false;
  const maxAgeSec = sessionProbeIntervalSec(account, defaults, store, nowMs);
  if (!accountNeedsRoutingProbeRefresh(account, defaults, store, nowMs, maxAgeSec)) return false;
  writeFileSync(probeStampPath(paths, account.id), String(nowMs), "utf8");
  spawn(process.execPath, [cliMjs, "probe", account.id], {
    detached: true,
    stdio: "ignore",
  }).unref();
  return true;
}
