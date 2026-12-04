import { StateStore } from "../db/store.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { AccountSpec, HungryConfig } from "../types.js";
import { collectAntigravityQuota } from "./antigravity.js";
import { collectClaudeQuota } from "./claude.js";
import { collectGrokQuota } from "./grok.js";
import { collectLocalHttpHealth } from "./local-http.js";
import type { CollectorRunResult } from "./types.js";

export type { CollectedWindowReading, CollectorRunResult } from "./types.js";

export async function probeSingleAccount(
  account: AccountSpec,
  paths: HungryPaths = resolveHungryPaths(),
  nowMs: number = Date.now(),
): Promise<CollectorRunResult> {
  switch (account.collector) {
    case "claude-oauth":
      return await collectClaudeQuota(account);
    case "grok-stdio":
      return await collectGrokQuota(account, paths);
    case "agy-cli":
      return await collectAntigravityQuota(account, paths, nowMs);
    case "local-http":
      return await collectLocalHttpHealth(account);
    case "manual":
      return {
        account_id: account.id,
        ok: true,
        status: "ok",
        latency_ms: 0,
        error_msg: null,
        readings: [],
        debug_payload: { note: "manual collector — update with set-quota" },
      };
  }
}

export async function probeAndRecordAccounts(
  config: HungryConfig,
  store: StateStore,
  paths: HungryPaths = resolveHungryPaths(),
  filterAccountId?: string,
): Promise<CollectorRunResult[]> {
  const targets = config.accounts.filter(
    (a) =>
      (filterAccountId ? a.id === filterAccountId : a.enabled) &&
      a.collector !== "manual",
  );

  const results = await Promise.all(
    targets.map(async (acct) => {
      const nowMs = Date.now();
      const res = await probeSingleAccount(acct, paths, nowMs);

      if (res.readings.length > 0) {
        for (const r of res.readings) {
          store.recordSnapshot({
            account_id: acct.id,
            window_id: r.window_id,
            probed_at_ms: nowMs,
            utilization: r.utilization,
            resets_at_ms: r.resets_at_ms,
            raw_used: r.raw_used ?? null,
            raw_limit: r.raw_limit ?? null,
            status: r.status,
            latency_ms: res.latency_ms,
            error_msg: r.error_msg ?? res.error_msg,
          });
        }
      } else {
        // Record failure status against every configured window so staleness & error reasons surface cleanly
        const winIds =
          acct.windows.length > 0
            ? acct.windows.map((w) => w.id)
            : ["__health__"];
        for (const wid of winIds) {
          store.recordSnapshot({
            account_id: acct.id,
            window_id: wid,
            probed_at_ms: nowMs,
            utilization: 0,
            resets_at_ms: null,
            status: res.status,
            latency_ms: res.latency_ms,
            error_msg: res.error_msg,
          });
        }
      }
      return res;
    }),
  );

  store.setMeta("last_probe_at_ms", Date.now());
  return results;
}
