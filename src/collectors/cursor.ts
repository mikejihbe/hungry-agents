import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { AccountSpec } from "../types.js";
import type { CollectedWindowReading, CollectorRunResult } from "./types.js";

const execFileAsync = promisify(execFile);

// Cursor's CLI talks to this Dashboard RPC with its login token (the same
// call the interactive /usage panel makes); there is no public usage API.
const USAGE_ENDPOINT =
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";

interface CursorAccessToken {
  token: string;
  source: string;
}

/**
 * Resolves the Cursor CLI access token the same way cursor-agent does:
 * macOS Keychain first (account `cursor-user`, service
 * `cursor-access-token`), then the ~/.cursor/auth.json fallback.
 */
export async function resolveCursorAccessToken(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<CursorAccessToken | null> {
  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-a", "cursor-user", "-s", "cursor-access-token", "-w"],
        { timeout: 4000 },
      );
      const token = stdout.trim();
      if (token.length > 0) {
        return { token, source: "keychain:cursor-access-token" };
      }
    } catch {
      // No Keychain entry; fall through to the file.
    }
  }
  const authFile = join(home, ".cursor", "auth.json");
  if (existsSync(authFile)) {
    try {
      const parsed = JSON.parse(readFileSync(authFile, "utf8")) as {
        accessToken?: string;
        access_token?: string;
      };
      const token = parsed.accessToken ?? parsed.access_token;
      if (typeof token === "string" && token.length > 0) {
        return { token, source: `file:${authFile}` };
      }
    } catch {
      // Unreadable auth file.
    }
  }
  return null;
}

export function extractCursorUsageMetrics(result: Record<string, unknown>): {
  usedFraction: number | null;
  resetsAtMs: number | null;
} {
  const planUsage = (result.planUsage ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;

  const totalPercentUsed = num(planUsage.totalPercentUsed);
  const limit = num(planUsage.limit);
  const totalSpend = num(planUsage.totalSpend);
  const includedSpend = num(planUsage.includedSpend);

  let usedFraction: number | null = null;
  if (totalPercentUsed !== null) {
    usedFraction = totalPercentUsed / 100.0;
  } else if (includedSpend !== null && limit !== null && limit > 0) {
    // Pace the included pool, not bonus/on-demand spend.
    usedFraction = includedSpend / limit;
  } else if (totalSpend !== null && limit !== null && limit > 0) {
    usedFraction = totalSpend / limit;
  }

  // billingCycleEnd arrives as an epoch-ms string from the RPC.
  let resetsAtMs: number | null = null;
  const rawEnd = result.billingCycleEnd;
  if (typeof rawEnd === "string" || typeof rawEnd === "number") {
    const parsed = Number(rawEnd);
    if (Number.isFinite(parsed) && parsed > 0) {
      resetsAtMs = parsed < 1e12 ? parsed * 1000 : parsed;
    }
  }

  return {
    usedFraction:
      usedFraction === null
        ? null
        : Math.max(0, Math.min(1, usedFraction)),
    resetsAtMs,
  };
}

export async function collectCursorQuota(
  account: AccountSpec,
): Promise<CollectorRunResult> {
  const start = Date.now();
  const timeoutMs = account.collector_options.timeout_ms ?? 7000;

  const creds = await resolveCursorAccessToken();
  if (!creds) {
    return {
      account_id: account.id,
      ok: false,
      status: "auth_err",
      latency_ms: Date.now() - start,
      error_msg:
        "No Cursor credentials found (macOS Keychain 'cursor-access-token' or ~/.cursor/auth.json). Run: hungry-agents login cursor",
      readings: [],
    };
  }

  try {
    const res = await fetch(USAGE_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latency = Date.now() - start;

    if (res.status === 401 || res.status === 403) {
      return {
        account_id: account.id,
        ok: false,
        status: "auth_err",
        latency_ms: latency,
        error_msg: `Cursor usage RPC rejected the stored token (HTTP ${res.status}). Run: hungry-agents login ${account.id}`,
        readings: [],
      };
    }
    if (!res.ok) {
      return {
        account_id: account.id,
        ok: false,
        status: "unreachable",
        latency_ms: latency,
        error_msg: `${USAGE_ENDPOINT} returned HTTP ${res.status}`,
        readings: [],
      };
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const { usedFraction, resetsAtMs } = extractCursorUsageMetrics(payload);
    if (usedFraction === null) {
      return {
        account_id: account.id,
        ok: false,
        status: "parse_err",
        latency_ms: latency,
        error_msg:
          "cursor GetCurrentPeriodUsage response did not include recognizable usage (planUsage.totalPercentUsed / limit). Set quota manually via: hungry-agents set-quota " +
          account.id +
          " <window> <pct>",
        readings: [],
        debug_payload: payload,
      };
    }

    const clamped = Math.max(0, Math.min(1, usedFraction));
    const readings: CollectedWindowReading[] = account.windows.map((w) => ({
      window_id: w.id,
      status: "ok",
      utilization: clamped,
      resets_at_ms: resetsAtMs,
      raw_used: Number((clamped * 100).toFixed(2)),
      raw_limit: 100,
    }));

    return {
      account_id: account.id,
      ok: true,
      status: "ok",
      latency_ms: latency,
      error_msg: null,
      readings,
      debug_payload: {
        token_source: creds.source,
        plan_usage: payload.planUsage ?? null,
        display_message: payload.displayMessage ?? null,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      account_id: account.id,
      ok: false,
      status: "unreachable",
      latency_ms: Date.now() - start,
      error_msg: `Cannot reach Cursor usage RPC: ${msg}`,
      readings: [],
    };
  }
}