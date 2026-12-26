import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AccountSpec } from "../types.js";
import { HeaderBag, parseRetryAfterMs } from "./rate-limit.js";
import { CollectedWindowReading, CollectorRunResult } from "./types.js";

/**
 * Cursor plan usage, read with the access token Cursor's CLI or IDE already
 * holds. Same approach as clanker-usage/cursor-cli-usage: the CLI stores its
 * JWT in `~/.config/cursor/auth.json` (Linux) or the macOS keychain service
 * `cursor-access-token` (2026.12+ CLI), and the IDE keeps one in its
 * `state.vscdb` SQLite database. Usage comes from
 * `aiserver.v1.DashboardService/GetCurrentPeriodUsage`.
 *
 * The response splits included usage into buckets: the overall
 * `totalPercentUsed`, an `autoPercentUsed` pool for auto-bucket models
 * (composer, grok-4.x, vega — reported in `autoBucketModels`), and an
 * `apiPercentUsed` pool for the remaining named models. We expose all three
 * as windows so tiers can bind to the pool their models actually draw on.
 */

const API_BASE = "https://api2.cursor.sh/aiserver.v1.DashboardService/";
const REQUEST_TIMEOUT_MS = 10_000;

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: HeaderBag;
  json: () => Promise<unknown>;
}>;

function configHome(): string {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

function cliAuthFileToken(): string | null {
  try {
    const raw = readFileSync(join(configHome(), "cursor", "auth.json"), "utf8");
    const token = (JSON.parse(raw) as { accessToken?: unknown }).accessToken;
    return typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
}

function macOSKeychainToken(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync(
      "security",
      ["find-generic-password", "-s", "cursor-access-token", "-w"],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

function ideStateDbToken(): string | null {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return null;
  }
  const dbPath =
    process.platform === "darwin"
      ? join(
          homedir(),
          "Library",
          "Application Support",
          "Cursor",
          "User",
          "globalStorage",
          "state.vscdb",
        )
      : join(configHome(), "Cursor", "User", "globalStorage", "state.vscdb");
  if (!existsSync(dbPath)) return null;
  try {
    const out = execFileSync(
      "sqlite3",
      [
        `file:${dbPath}?mode=ro`,
        "SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken' LIMIT 1;",
      ],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    // Electron safeStorage wraps the IDE token (`cursor-safe-storage:v1:...`);
    // only a plaintext JWT is usable here.
    if (!out || out.split(".").length !== 3) return null;
    return out;
  } catch {
    return null;
  }
}

export function resolveCursorAccessToken(account: AccountSpec): string | null {
  const explicit = account.collector_options.auth_file;
  if (explicit) {
    // An explicit auth_file is authoritative: never fall through to the
    // machine's keychain or IDE database behind the user's back.
    try {
      const raw = readFileSync(explicit, "utf8");
      const token = (JSON.parse(raw) as { accessToken?: unknown }).accessToken;
      return typeof token === "string" && token ? token : null;
    } catch {
      return null;
    }
  }
  return cliAuthFileToken() ?? macOSKeychainToken() ?? ideStateDbToken();
}

interface DashboardUsageResponse {
  billingCycleStart?: string;
  billingCycleEnd?: string;
  planUsage?: {
    totalPercentUsed?: number;
    autoPercentUsed?: number;
    apiPercentUsed?: number;
  };
  spendLimitUsage?: unknown;
  displayMessage?: string;
}

/** `percentUsed` is 0..100, as the dashboard reports it. */
function windowReading(
  windowId: string,
  percentUsed: number,
  resetsAtMs: number,
): CollectedWindowReading {
  return {
    window_id: windowId,
    status: "ok",
    utilization: percentUsed / 100,
    resets_at_ms: resetsAtMs,
    error_msg: null,
  };
}

export async function collectCursorQuota(
  account: AccountSpec,
  nowMs: number = Date.now(),
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
): Promise<CollectorRunResult> {
  const started = Date.now();
  const token = resolveCursorAccessToken(account);
  if (!token) {
    return {
      account_id: account.id,
      ok: false,
      status: "auth_err",
      latency_ms: Date.now() - started,
      error_msg: account.collector_options.auth_file
        ? `Cursor is not signed in: no access token in the account auth_file ${account.collector_options.auth_file}`
        : "Cursor is not signed in: no access token in ~/.config/cursor/auth.json, the macOS keychain (cursor-access-token), or the IDE state database",
      readings: [],
    };
  }

  try {
    const res = await fetchImpl(API_BASE + "GetCurrentPeriodUsage", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Connect-Protocol-Version": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const latency = Date.now() - started;
    if (res.status === 401 || res.status === 403) {
      return {
        account_id: account.id,
        ok: false,
        status: "auth_err",
        latency_ms: latency,
        error_msg: `Cursor dashboard HTTP ${res.status}`,
        readings: [],
      };
    }
    if (res.status === 429) {
      return {
        account_id: account.id,
        ok: false,
        status: "rate_limited",
        latency_ms: latency,
        retry_after_ms: parseRetryAfterMs(res.headers, nowMs),
        error_msg: "Cursor dashboard HTTP 429",
        readings: [],
      };
    }
    if (!res.ok) {
      throw new Error(`Cursor dashboard HTTP ${res.status}`);
    }
    const usage = (await res.json()) as DashboardUsageResponse;
    const planUsage = usage.planUsage;
    if (
      !planUsage ||
      typeof planUsage.totalPercentUsed !== "number" ||
      !usage.billingCycleEnd ||
      !/^\d+$/.test(usage.billingCycleEnd)
    ) {
      throw new Error(
        "Cursor usage response did not contain planUsage.totalPercentUsed and billingCycleEnd",
      );
    }
    const resetsAtMs = Number(usage.billingCycleEnd);
    const readings = [
      windowReading("billing-cycle", planUsage.totalPercentUsed, resetsAtMs),
    ];
    if (typeof planUsage.autoPercentUsed === "number") {
      readings.push(
        windowReading("billing-cycle-auto", planUsage.autoPercentUsed, resetsAtMs),
      );
    }
    if (typeof planUsage.apiPercentUsed === "number") {
      readings.push(
        windowReading("billing-cycle-api", planUsage.apiPercentUsed, resetsAtMs),
      );
    }

    return {
      account_id: account.id,
      ok: true,
      status: "ok",
      latency_ms: Date.now() - started,
      error_msg: null,
      readings,
      debug_payload: {
        billing_cycle_start: usage.billingCycleStart ?? null,
        spend_limit: usage.spendLimitUsage ?? null,
        display_message: usage.displayMessage ?? null,
        measured_at_ms: nowMs,
      },
    };
  } catch (err) {
    return {
      account_id: account.id,
      ok: false,
      status: "unreachable",
      latency_ms: Date.now() - started,
      error_msg: err instanceof Error ? err.message : String(err),
      readings: [],
    };
  }
}