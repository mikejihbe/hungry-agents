import { writeFileSync } from "node:fs";
import { applyAutoDiscoveryToAccount } from "./auto-discovery.js";
import { probeStampPath } from "../scheduler/probe-stamp.js";
import { updateConfig } from "../config/schema.js";
import { type HungryPaths, resolveHungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import type { AccountSpec, HungryConfig } from "../types.js";
import { collectAntigravityQuota } from "./antigravity.js";
import { collectClaudeQuota } from "./claude.js";
import { collectCodexQuota } from "./codex.js";
import { collectCursorQuota } from "./cursor.js";
import { collectGrokQuota } from "./grok.js";
import { collectLocalHttpHealth } from "./local-http.js";
import { formatRetryCountdown } from "../state/rate-limit.js";
import type { CollectedWindowReading, CollectorRunResult } from "./types.js";

export async function probeSingleAccount(
  account: AccountSpec,
  nowMs: number = Date.now(),
): Promise<CollectorRunResult> {
  switch (account.collector) {
    case "claude-oauth":
      return await collectClaudeQuota(account);
    case "grok-stdio":
      return await collectGrokQuota(account);
    case "agy-cli":
      return await collectAntigravityQuota(account, nowMs);
    case "cursor-dashboard":
      return await collectCursorQuota(account, nowMs);
    case "codex-app-server":
      return await collectCodexQuota(account);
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
  store: FsStateStore,
  paths: HungryPaths = resolveHungryPaths(),
  filterAccountId?: string,
  opts: {
    persistDiscoveredConfig?: boolean;
    force?: boolean | undefined;
    /** The caller chose an overage mode, so what the provider reports must not change it. */
    keepOverageMode?: boolean;
    nowMs?: number;
  } = {},
): Promise<{ results: CollectorRunResult[]; discoveryNotes: string[] }> {
  const targets = config.accounts.filter(
    (a) =>
      (filterAccountId ? a.id === filterAccountId : a.enabled) &&
      a.collector !== "manual",
  );

  const discover = (account: AccountSpec, probeResult: CollectorRunResult, { defaults }: HungryConfig) =>
    applyAutoDiscoveryToAccount({ account, probeResult, defaults, explicitOverageFlagPassed: opts.keepOverageMode });
  const discovered = new Map<string, CollectorRunResult>();
  const discoveryNotes: string[] = [];

  const results = await Promise.all(
    targets.map(async (acct): Promise<CollectorRunResult> => {
      const nowMs = opts.nowMs ?? Date.now();
      const activeRateLimit = !opts.force
        ? store.getActiveAccountRateLimit(acct.id, nowMs)
        : null;
      if (activeRateLimit) {
        const waitStr = formatRetryCountdown(activeRateLimit.retry_at_ms, nowMs);
        const baseErr =
          activeRateLimit.error_msg ?? "Usage probe endpoint returned HTTP 429";
        return {
          account_id: acct.id,
          ok: false,
          status: "rate_limited",
          latency_ms: 0,
          rate_limited_until_ms: activeRateLimit.retry_at_ms,
          error_msg: `${baseErr} (probe cooling down for ${waitStr})`,
          readings: [],
        };
      }

      writeFileSync(probeStampPath(paths, acct.id), String(nowMs), "utf8");
      const res = await probeSingleAccount(acct, nowMs);

      if (res.ok) {
        const disc = discover(acct, res, config);
        if (disc.changed) {
          discovered.set(acct.id, res);
          for (const note of disc.notes) {
            discoveryNotes.push(`${acct.id}: ${note}`);
          }
        }
      }

      if (res.status === "rate_limited" && res.readings.length === 0) {
        // Keep the windows as they were on an HTTP 429; record only the cooldown.
        res.rate_limited_until_ms = store.recordAccountRateLimit(acct.id, {
          now_ms: nowMs,
          retry_after_ms: res.retry_after_ms,
          error_msg: res.error_msg,
        }).retry_at_ms;
        return res;
      }
      const failed = (windowId: string): CollectedWindowReading => ({
        window_id: windowId,
        status: res.status,
        utilization: 0,
        resets_at_ms: null,
      });
      const windowIds = acct.windows.length > 0 ? acct.windows.map((w) => w.id) : ["__health__"];
      const readings = res.readings.length > 0 ? res.readings : windowIds.map(failed);
      store.recordAccountQuotes(
        acct.id,
        readings.map((r) => ({
          ...r,
          account_id: acct.id,
          probed_at_ms: nowMs,
          latency_ms: res.latency_ms,
          error_msg: r.error_msg ?? res.error_msg,
        })),
        res.extra_usage_enabled,
      );
      return res;
    }),
  );

  if (discovered.size > 0 && opts.persistDiscoveredConfig !== false) {
    // Another process may have changed the file while we asked the providers.
    updateConfig(paths, (stored) => {
      for (const account of stored.accounts) {
        const found = discovered.get(account.id);
        if (found) discover(account, found, stored);
      }
    });
  }

  return { results, discoveryNotes };
}
