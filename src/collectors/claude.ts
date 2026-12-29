import { unsignedEnv } from "../harness/account-home.js";
import { VERSION } from "../types.js";
import { homedir } from "node:os";
import type { AccountSpec } from "../types.js";
import { extractClaudeCredentials, readClaudeCredentialStore } from "./claude-credential-store.js";
import { ensureClaudeOAuthFresh, oauthNeedsRefresh, resolveClaudeConfigDir } from "./claude-oauth-refresh.js";
import { missingReading, parseTimestamp, ProbeFailure, runProbe } from "./probe.js";
import { parseRetryAfterMs } from "../state/rate-limit.js";
import type { CollectedWindowReading, CollectorRunResult, DiscoveredWindowMeta } from "./types.js";

interface ClaudeToken {
  token: string | null;
  expiresAtMs: number | null;
  source: string;
  /** A token from the environment has no refresh token behind it. */
  fixed?: boolean;
}

function resolveClaudeOAuthToken(account: AccountSpec): ClaudeToken {
  const envToken = account.env["CLAUDE_CODE_OAUTH_TOKEN"] ?? unsignedEnv()["CLAUDE_CODE_OAUTH_TOKEN"];
  const fromEnv = envToken ? extractClaudeCredentials(envToken) : null;
  if (fromEnv?.token) return { ...fromEnv, source: "env:CLAUDE_CODE_OAUTH_TOKEN", fixed: true };
  const configDir = resolveClaudeConfigDir(account, homedir());
  return (
    readClaudeCredentialStore(configDir) ?? { token: null, expiresAtMs: null, source: `missing(${configDir})` }
  );
}

const CLAUDE_WINDOWS = [
  { key: "five_hour", id: "5h", hours: 5, always: true },
  { key: "seven_day", id: "7d", hours: 168, always: true },
  { key: "seven_day_fable", id: "7d-fable", hours: 168, always: false },
  { key: "seven_day_opus", id: "7d-opus", hours: 168, always: false },
  { key: "seven_day_sonnet", id: "7d-sonnet", hours: 168, always: false },
] as const;

type AnthropicUsageResponse = {
  [K in (typeof CLAUDE_WINDOWS)[number]["key"]]?: { utilization: number | null; resets_at: string | null } | null;
} & { extra_usage?: { is_enabled?: boolean; utilization?: number | null } | null };

export function parseAnthropicUsageBody(
  body: AnthropicUsageResponse,
  account: AccountSpec,
): {
  readings: CollectedWindowReading[];
  discovered: DiscoveredWindowMeta[];
  extraUsageEnabled: boolean | null;
} {
  const discovered: DiscoveredWindowMeta[] = [];
  const readings = new Map<string, CollectedWindowReading>();
  for (const { key, id, hours, always } of CLAUDE_WINDOWS) {
    const reported = body[key];
    if (reported === undefined) continue;
    const percentUsed = Number(reported?.utilization ?? 0);
    const reading: CollectedWindowReading = {
      window_id: id,
      status: "ok",
      utilization: Math.max(0, percentUsed / 100),
      resets_at_ms: parseTimestamp(reported?.resets_at),
      duration_hours_hint: hours,
      raw_used: percentUsed,
      raw_limit: 100,
    };
    readings.set(id, reading);
    // An account may name its window after the API's own key.
    if (reported) readings.set(key, { ...reading, window_id: key });
    // A null model window means the plan has no separate limit for that model.
    if (reported || always) {
      discovered.push({
        id,
        duration_hours: hours,
        utilization: reading.utilization,
        resets_at_ms: reading.resets_at_ms,
        always_register: true,
      });
    }
  }
  const windowIds = new Set([...account.windows, ...discovered].map((w) => w.id));
  return {
    readings: [...windowIds].map(
      (id) => readings.get(id) ?? missingReading(id, `Window "${id}" not present in Claude OAuth usage response`),
    ),
    discovered,
    extraUsageEnabled: body.extra_usage?.is_enabled ?? null,
  };
}

async function errorDetail(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown }; message?: unknown };
    const message = body?.error?.message ?? body?.message;
    return typeof message === "string" ? message.trim().slice(0, 160) || null : null;
  } catch {
    return null;
  }
}

const isRefused = (res: Response): boolean => res.status === 401 || res.status === 403;

async function failureFor(res: Response, account: AccountSpec, auth: ClaudeToken): Promise<ProbeFailure> {
  if (!isRefused(res) && res.status !== 429) {
    return new ProbeFailure("unreachable", `Anthropic usage endpoint returned HTTP ${res.status}`);
  }
  const detail = await errorDetail(res);
  const suffix = detail ? `: ${detail}` : "";
  const debug = { token_source: auth.source, http_status: res.status, api_detail: detail };
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res.headers);
    return new ProbeFailure("rate_limited", `Anthropic usage endpoint returned HTTP 429${suffix}`, {
      retry_after_ms: retryAfterMs,
      debug_payload: { ...debug, retry_after_ms: retryAfterMs },
    });
  }
  const expired = auth.expiresAtMs !== null && auth.expiresAtMs <= Date.now();
  return new ProbeFailure(
    "auth_err",
    `Claude OAuth token ${expired ? "expired" : "rejected"} (HTTP ${res.status})${suffix} — run "hungry-agents login ${account.id}"`,
    { debug_payload: { ...debug, expires_at_ms: auth.expiresAtMs, token_expired: expired } },
  );
}

export function collectClaudeQuota(account: AccountSpec): Promise<CollectorRunResult> {
  return runProbe(account, async () => {
    let auth = resolveClaudeOAuthToken(account);
    if (!auth.token) {
      throw new ProbeFailure(
        "auth_err",
        `No Claude OAuth credentials found for "${account.id}" (${auth.source}) — run "hungry-agents login ${account.id}"`,
      );
    }
    /** Refreshes the stored token; on any failure the one we have stays in use. */
    const refresh = async (force: boolean): Promise<void> => {
      if (auth.fixed) return;
      try {
        await ensureClaudeOAuthFresh(account, { force });
        const reread = resolveClaudeOAuthToken(account);
        if (reread.token) auth = reread;
      } catch {
        // The request below reports what is wrong with the current token.
      }
    };
    const baseUrl = (account.collector_options.base_url ?? "https://api.anthropic.com").replace(/\/$/, "");
    const fetchUsage = () =>
      fetch(`${baseUrl}/api/oauth/usage`, {
        headers: {
          Authorization: `Bearer ${auth.token}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
          "User-Agent": `hungry-agents/${VERSION}`,
        },
        signal: AbortSignal.timeout(account.collector_options.timeout_ms ?? 10000),
      });

    if (oauthNeedsRefresh(auth.expiresAtMs)) await refresh(false);
    let res = await fetchUsage();
    if (isRefused(res)) {
      const refusedToken = auth.token;
      await refresh(true);
      if (auth.token !== refusedToken) res = await fetchUsage();
    }
    if (!res.ok) throw await failureFor(res, account, auth);

    const { readings, discovered, extraUsageEnabled } = parseAnthropicUsageBody(
      (await res.json()) as AnthropicUsageResponse,
      account,
    );
    return {
      readings,
      extra_usage_enabled: extraUsageEnabled,
      discovered_windows: discovered,
      debug_payload: {
        token_source: auth.source,
        extra_usage_enabled: extraUsageEnabled,
        discovered_windows: discovered.map((d) => d.id),
      },
    };
  });
}
