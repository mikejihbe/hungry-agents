import { probeAndRecordAccounts } from "../collectors/index.js";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  AccountSpec,
  DefaultsConfig,
  HarnessId,
  HungryConfig,
} from "../types.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";

/** True when an included-only account must not route until quota is re-fetched. */
export function accountNeedsRoutingProbeRefresh(
  account: AccountSpec,
  defaults: DefaultsConfig,
  store: FsStateStore,
  nowMs: number,
): boolean {
  if (!account.enabled || account.collector === "manual") {
    return false;
  }
  if (!account.included_only) {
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
    return ageSec > defaults.max_probe_staleness_sec;
  }

  const ctx = new StoreEvaluationContext(store);
  return evaluateAccountQuota(account, defaults, ctx, nowMs).probeFailClosed;
}

export interface EnsureFreshProbesOptions {
  cli?: HarnessId;
  accountIds?: string[];
  nowMs?: number;
  quiet?: boolean;
}

/** Poll live usage for stale/missing included-only meters before scheduling a session. */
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
    if (
      accountNeedsRoutingProbeRefresh(account, config.defaults, store, nowMs)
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