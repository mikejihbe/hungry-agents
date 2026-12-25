import { spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { probeAndRecordAccounts } from "../collectors/index.js";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  AccountSpec,
  DefaultsConfig,
  HarnessId,
  HungryConfig,
} from "../types.js";
import { probeStampPath } from "./probe-stamp.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";

const RATE_LIMIT_PROBE_COOLDOWN_SEC = 120;
/** A check answers for this long, whether it worked or not: more often gets us rate limited. */
export const ROUTING_PROBE_MIN_INTERVAL_SEC = 300;

function accountRecentlyRateLimited(
  account: AccountSpec,
  store: FsStateStore,
  nowMs: number,
): boolean {
  const winIds =
    account.windows.length > 0
      ? account.windows.map((w) => w.id)
      : ["__health__"];
  return winIds.some((wid) => {
    const q = store.getWindowQuote(account.id, wid);
    if (!q || q.status !== "rate_limited") return false;
    const ageSec = Math.max(0, (nowMs - q.probed_at_ms) / 1000);
    return ageSec < RATE_LIMIT_PROBE_COOLDOWN_SEC;
  });
}

/** True if any process asked the provider about this account that recently. */
function probeAttemptedWithin(
  paths: HungryPaths,
  accountId: string,
  seconds: number,
  nowMs: number,
): boolean {
  const stamp = probeStampPath(paths, accountId);
  return existsSync(stamp) && nowMs - statSync(stamp).mtimeMs < seconds * 1000;
}

/** True when a metered account's quota is missing, failed, or older than `maxAgeSec`. */
export function accountNeedsRoutingProbeRefresh(
  account: AccountSpec,
  defaults: DefaultsConfig,
  store: FsStateStore,
  nowMs: number,
  maxAgeSec: number = defaults.max_probe_staleness_sec,
): boolean {
  if (!account.enabled || account.collector === "manual") {
    return false;
  }
  if (accountRecentlyRateLimited(account, store, nowMs)) {
    return false;
  }

  if (account.windows.length === 0) {
    if (account.collector !== "local-http") {
      return false;
    }
    const health = store.getWindowQuote(account.id, "__health__");
    if (!health || health.status !== "ok") {
      return true;
    }
    const ageSec = Math.max(0, (nowMs - health.probed_at_ms) / 1000);
    return ageSec > maxAgeSec;
  }

  const ctx = new StoreEvaluationContext(store);
  return evaluateAccountQuota(account, defaults, ctx, nowMs).windows.some(
    (w) =>
      w.probe_status !== "ok" ||
      (w.probe_age_sec !== null && w.probe_age_sec > maxAgeSec),
  );
}

export interface EnsureFreshProbesOptions {
  cli?: HarnessId;
  accountIds?: string[];
  nowMs?: number;
  quiet?: boolean;
  maxAgeSec?: number;
}

/** Poll live usage for stale/missing meters before scheduling a session. */
export async function ensureFreshProbesForRouting(
  config: HungryConfig,
  store: FsStateStore,
  paths: HungryPaths,
  options: EnsureFreshProbesOptions = {},
): Promise<{ refreshed: string[]; failed: string[] }> {
  const nowMs = options.nowMs ?? Date.now();
  const toRefresh: string[] = [];

  for (const account of config.accounts) {
    if (options.accountIds && !options.accountIds.includes(account.id)) {
      continue;
    }
    if (options.cli && account.cli !== options.cli) {
      continue;
    }
    const minGapSec = Math.min(
      options.maxAgeSec ?? config.defaults.max_probe_staleness_sec,
      ROUTING_PROBE_MIN_INTERVAL_SEC,
    );
    if (probeAttemptedWithin(paths, account.id, minGapSec, nowMs)) {
      continue;
    }
    if (
      accountNeedsRoutingProbeRefresh(
        account,
        config.defaults,
        store,
        nowMs,
        options.maxAgeSec,
      )
    ) {
      toRefresh.push(account.id);
    }
  }

  if (toRefresh.length === 0) {
    return { refreshed: [], failed: [] };
  }

  const writeStatus =
    !options.quiet && process.env.HUNGRY_AGENTS_QUIET !== "1";

  const refreshed: string[] = [];
  const failed: string[] = [];

  for (const accountId of toRefresh) {
    if (writeStatus) {
      process.stderr.write(
        `[hungry-agents] Refreshing quota for "${accountId}" before routing (stale or missing probe)...\n`,
      );
    }
    const { results } = await probeAndRecordAccounts(
      config,
      store,
      paths,
      accountId,
    );
    const res = results[0];
    if (res?.ok) {
      refreshed.push(accountId);
    } else {
      failed.push(accountId);
    }
  }

  return { refreshed, failed };
}
/**
 * Refreshes a session's quota without blocking the hook that noticed it was stale:
 * starts a detached `probe`, so a later hook reads the new numbers.
 */
export function probeInBackgroundIfStale(
  config: HungryConfig,
  store: FsStateStore,
  paths: HungryPaths,
  leaseId: string,
  cliMjs: string,
  nowMs: number = Date.now(),
): boolean {
  const lease = store.getLease(leaseId);
  const account = config.accounts.find((a) => a.id === lease?.account_id);
  if (!account) return false;
  const interval = config.defaults.probe_interval_sec;
  if (
    !accountNeedsRoutingProbeRefresh(
      account,
      config.defaults,
      store,
      nowMs,
      interval,
    )
  ) {
    return false;
  }
  const marker = probeStampPath(paths, account.id);
  if (existsSync(marker) && nowMs - statSync(marker).mtimeMs < 60_000) {
    return false;
  }
  writeFileSync(marker, String(nowMs), "utf8");
  spawn(process.execPath, [cliMjs, "probe", account.id], {
    detached: true,
    stdio: "ignore",
  }).unref();
  return true;
}
