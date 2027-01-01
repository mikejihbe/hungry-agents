import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountSpec } from "../types.js";
import { ProbeFailure, runProbe } from "./probe.js";
import { type HeaderBag, parseRetryAfterMs } from "../state/rate-limit.js";
import type { CollectorRunResult } from "./types.js";
import { commandFor } from "../harness/find-binary.js";
import { grokEnv } from "../harness/account-home.js";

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
  return process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
}

function authFileToken(path: string): string | null {
  try {
    const token = (JSON.parse(readFileSync(path, "utf8")) as { accessToken?: unknown }).accessToken;
    return typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
}

/** The Cursor token a `grok` account holds when it was signed in through Cursor rather than xAI. */
export function grokCursorToken(account: AccountSpec): string | null {
  try {
    const store = JSON.parse(readFileSync(grokEnv(account).GROK_AUTH_PATH, "utf8")) as {
      "cursor::session"?: { key?: string };
    };
    return store["cursor::session"]?.key ?? null;
  } catch {
    return null;
  }
}

function commandOutput(command: string, args: string[]): string | null {
  try {
    const out = execFileSync(...commandFor(command, args), {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

function ideStateDbToken(): string | null {
  const base = {
    darwin: join(homedir(), "Library", "Application Support"),
    linux: configHome(),
  }[process.platform as string];
  if (!base) return null;
  const dbPath = join(base, "Cursor", "User", "globalStorage", "state.vscdb");
  if (!existsSync(dbPath)) return null;
  const token = commandOutput("sqlite3", [
    `file:${dbPath}?mode=ro`,
    "SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken' LIMIT 1;",
  ]);
  // Electron safeStorage wraps the IDE token (`cursor-safe-storage:v1:...`);
  // only a plaintext JWT is usable here.
  return token?.split(".").length === 3 ? token : null;
}

function resolveCursorAccessToken(account: AccountSpec): string | null {
  if (account.cli === "grok") return grokCursorToken(account);
  // An explicit auth_file is authoritative: never fall through to the
  // machine's keychain or IDE database behind the user's back.
  const explicit = account.collector_options.auth_file;
  if (explicit) return authFileToken(explicit);
  const keychain = () =>
    process.platform === "darwin"
      ? commandOutput("security", ["find-generic-password", "-s", "cursor-access-token", "-w"])
      : null;
  return authFileToken(join(configHome(), "cursor", "auth.json")) ?? keychain() ?? ideStateDbToken();
}

interface DashboardUsageResponse {
  billingCycleStart?: string;
  billingCycleEnd?: string;
  /** Percentages are 0..100. A pool at zero is left out of the JSON. */
  planUsage?: { totalPercentUsed?: number; autoPercentUsed?: number; apiPercentUsed?: number };
  spendLimitUsage?: unknown;
  displayMessage?: string;
}

export function collectCursorQuota(
  account: AccountSpec,
  nowMs: number = Date.now(),
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
): Promise<CollectorRunResult> {
  return runProbe(account, async () => {
    const token = resolveCursorAccessToken(account);
    if (!token) {
      const looked = account.collector_options.auth_file
        ? `the account auth_file ${account.collector_options.auth_file}`
        : "~/.config/cursor/auth.json, the macOS keychain (cursor-access-token), or the IDE state database";
      throw new ProbeFailure("auth_err", `Cursor is not signed in: no access token in ${looked}`);
    }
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
    if (!res.ok) {
      const status =
        { 401: "auth_err", 403: "auth_err", 429: "rate_limited" }[res.status] ?? "unreachable";
      throw new ProbeFailure(status as ProbeFailure["status"], `Cursor dashboard HTTP ${res.status}`, {
        retry_after_ms: res.status === 429 ? parseRetryAfterMs(res.headers, nowMs) : undefined,
      });
    }

    const usage = (await res.json()) as DashboardUsageResponse;
    if (!usage.planUsage || !/^\d+$/.test(usage.billingCycleEnd ?? "")) {
      throw new Error("Cursor usage response did not contain planUsage and billingCycleEnd");
    }
    // Skipping an omitted pool would keep its last reading forever.
    const { totalPercentUsed = 0, autoPercentUsed = 0, apiPercentUsed = 0 } = usage.planUsage;
    const pools: [string, number][] = [
      ["billing-cycle", totalPercentUsed],
      ["billing-cycle-auto", autoPercentUsed],
      ["billing-cycle-api", apiPercentUsed],
    ];
    return {
      readings: pools.map(([windowId, percentUsed]) => ({
        window_id: windowId,
        status: "ok" as const,
        utilization: percentUsed / 100,
        resets_at_ms: Number(usage.billingCycleEnd),
      })),
      debug_payload: {
        billing_cycle_start: usage.billingCycleStart ?? null,
        spend_limit: usage.spendLimitUsage ?? null,
        display_message: usage.displayMessage ?? null,
        measured_at_ms: nowMs,
      },
    };
  });
}
