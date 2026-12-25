import { writeFileSync } from "node:fs";
import { probeStampPath } from "../scheduler/probe-stamp.js";
import { applyAutoDiscoveryToAccount } from "../config/mutate.js";
import { saveConfig } from "../config/schema.js";
import { HungryPaths, resolveHungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { AccountSpec, HungryConfig } from "../types.js";
import { collectAntigravityQuota } from "./antigravity.js";
import { collectClaudeQuota } from "./claude.js";
import { collectCursorQuota } from "./cursor.js";
import { collectGrokQuota } from "./grok.js";
import { collectLocalHttpHealth } from "./local-http.js";
import type { CollectorRunResult } from "./types.js";

export type {
  CollectedWindowReading,
  CollectorRunResult,
  DiscoveredWindowMeta,
} from "./types.js";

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
    case "cursor-dashboard":
      return await collectCursorQuota(account, nowMs);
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

function accountHasOkWindowQuote(
  store: FsStateStore,
  account: AccountSpec,
): boolean {
  const winIds =
    account.windows.length > 0
      ? account.windows.map((w) => w.id)
      : ["__health__"];
  return winIds.some(
    (wid) => store.getWindowQuote(account.id, wid)?.status === "ok",
  );
}

export async function probeAndRecordAccounts(
  config: HungryConfig,
  store: FsStateStore,
  paths: HungryPaths = resolveHungryPaths(),
  filterAccountId?: string,
  opts: { persistDiscoveredConfig?: boolean } = {},
): Promise<{ results: CollectorRunResult[]; discoveryNotes: string[] }> {
  const targets = config.accounts.filter(
    (a) =>
      (filterAccountId ? a.id === filterAccountId : a.enabled) &&
      a.collector !== "manual",
  );

  let anyConfigChanged = false;
  const discoveryNotes: string[] = [];

  const results = await Promise.all(
    targets.map(async (acct) => {
      const nowMs = Date.now();
      writeFileSync(probeStampPath(paths, acct.id), String(nowMs), "utf8");
      const res = await probeSingleAccount(acct, paths, nowMs);

      if (res.ok) {
        const disc = applyAutoDiscoveryToAccount({
          account: acct,
          probeResult: res,
          defaults: config.defaults,
        });
        if (disc.changed) {
          anyConfigChanged = true;
          for (const note of disc.notes) {
            discoveryNotes.push(`${acct.id}: ${note}`);
          }
        }
      }

      if (res.readings.length > 0) {
        store.recordAccountQuotes(
          acct.id,
          res.readings.map((r) => ({
            account_id: acct.id,
            window_id: r.window_id,
            probed_at_ms: nowMs,
            utilization: r.utilization,
            resets_at_ms: r.resets_at_ms,
            duration_hours_hint: r.duration_hours_hint,
            raw_used: r.raw_used ?? null,
            raw_limit: r.raw_limit ?? null,
            status: r.status,
            latency_ms: res.latency_ms,
            error_msg: r.error_msg ?? res.error_msg,
          })),
          res.extra_usage_enabled,
        );
      } else if (
        res.status === "rate_limited" &&
        accountHasOkWindowQuote(store, acct)
      ) {
        // Keep last good readings so routing isn't blocked after Anthropic HTTP 429.
      } else {
        const winIds =
          acct.windows.length > 0
            ? acct.windows.map((w) => w.id)
            : ["__health__"];
        store.recordAccountQuotes(
          acct.id,
          winIds.map((wid) => ({
            account_id: acct.id,
            window_id: wid,
            probed_at_ms: nowMs,
            utilization: 0,
            resets_at_ms: null,
            status: res.status,
            latency_ms: res.latency_ms,
            error_msg: res.error_msg,
          })),
          res.extra_usage_enabled,
        );
      }
      return res;
    }),
  );

  if (anyConfigChanged && opts.persistDiscoveredConfig !== false) {
    saveConfig(config, paths);
  }

  return { results, discoveryNotes };
}
