import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { codexHome, withCodexAppServer } from "../harness/codex-app-server.js";
import { findBinary } from "../harness/find-binary.js";
import { type HungryPaths, toSafeFileSlug } from "../paths.js";
import type { AccountSpec } from "../types.js";
import { clampFraction, percentReading, ProbeFailure, runProbe } from "./probe.js";
import type { CollectorRunResult, DiscoveredWindowMeta } from "./types.js";

interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

/** The part of `account/rateLimits/read` we use. */
export interface CodexRateLimits {
  ordinaryUsageAllowed?: boolean | null;
  rateLimits: {
    primary?: RateLimitWindow | null;
    secondary?: RateLimitWindow | null;
    credits?: { hasCredits: boolean; unlimited: boolean } | null;
    rateLimitReachedType?: string | null;
  };
}

/** Codex names windows by length only: 300 minutes is `5h`, 10080 is `7d`. */
function windowId(hours: number): string {
  return hours >= 24 && hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
}

export function codexReadings(
  account: AccountSpec,
  limits: CodexRateLimits,
): Pick<CollectorRunResult, "readings" | "discovered_windows" | "extra_usage_enabled"> {
  const { primary, secondary, credits, rateLimitReachedType } = limits.rateLimits;
  const spent = Boolean(rateLimitReachedType) || limits.ordinaryUsageAllowed === false;
  const discovered: DiscoveredWindowMeta[] = [primary, secondary].flatMap((w) => {
    if (!w?.windowDurationMins) return [];
    const hours = Math.round(w.windowDurationMins / 60);
    const utilization = spent ? 1 : clampFraction(w.usedPercent / 100);
    return [{ id: windowId(hours), duration_hours: hours, utilization, resets_at_ms: w.resetsAt && w.resetsAt * 1000 }];
  });
  const ids = new Set([...account.windows.map((w) => w.id), ...discovered.map((w) => w.id)]);
  return {
    // A plan with no limit of some length has used none of it.
    readings: [...ids].map((id) => {
      const found = discovered.find((w) => w.id === id);
      return percentReading(id, found?.utilization ?? (spent ? 1 : 0), found?.resets_at_ms ?? null);
    }),
    discovered_windows: discovered,
    extra_usage_enabled: credits ? credits.hasCredits || credits.unlimited : null,
  };
}

export function collectCodexQuota(account: AccountSpec, paths: HungryPaths): Promise<CollectorRunResult> {
  return runProbe(account, async () => {
    const binary = account.collector_options.binary ?? findBinary("codex");
    if (!binary) throw new ProbeFailure("unreachable", "codex binary not found on PATH");
    const home = codexHome(account, account.profile_dir ?? join(paths.profilesDir, toSafeFileSlug(account.id)));
    mkdirSync(home, { recursive: true, mode: 0o700 });
    try {
      const limits = await withCodexAppServer(
        binary,
        { ...process.env, ...account.env, CODEX_HOME: home },
        account.collector_options.timeout_ms ?? 10_000,
        (call) => call<CodexRateLimits>("account/rateLimits/read", null),
      );
      return { ...codexReadings(account, limits), debug_payload: limits };
    } catch (err) {
      const message = (err as Error).message;
      if (!/auth|login|token/i.test(message)) throw err;
      throw new ProbeFailure("auth_err", `${message}. Run: hungry-agents login ${account.id}`);
    }
  });
}
