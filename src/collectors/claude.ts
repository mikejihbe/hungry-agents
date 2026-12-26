import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expandTilde } from "../paths.js";
import { AccountSpec, ProbeStatus } from "../types.js";
import {
  ensureClaudeOAuthFresh,
  oauthNeedsRefresh,
} from "./claude-oauth-refresh.js";
import { parseRetryAfterMs } from "./rate-limit.js";
import type {
  CollectedWindowReading,
  CollectorRunResult,
  DiscoveredWindowMeta,
} from "./types.js";

const execFileAsync = promisify(execFile);

interface ClaudeCredentialsJson {
  claudeAiOauth?: {
    accessToken?: string;
    expiresAt?: number;
  };
  accessToken?: string;
}

interface AnthropicWindowPayload {
  utilization: number | null;
  resets_at: string | null;
}

interface AnthropicUsageResponse {
  five_hour?: AnthropicWindowPayload | null;
  seven_day?: AnthropicWindowPayload | null;
  seven_day_opus?: AnthropicWindowPayload | null;
  seven_day_sonnet?: AnthropicWindowPayload | null;
  seven_day_fable?: AnthropicWindowPayload | null;
  extra_usage?: {
    is_enabled?: boolean;
    utilization?: number | null;
  } | null;
  [key: string]: unknown;
}

export function computeClaudeKeychainServiceName(
  claudeConfigDir: string | undefined,
  home: string = homedir(),
): string {
  const defaultDir = resolve(join(home, ".claude"));
  if (!claudeConfigDir) {
    return "Claude Code-credentials";
  }
  const resolved = resolve(expandTilde(claudeConfigDir, home));
  if (resolved === defaultDir) {
    return "Claude Code-credentials";
  }
  const suffix = createHash("sha256").update(resolved).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
}

export interface ExtractedClaudeCredentials {
  token: string | null;
  expiresAtMs: number | null;
}

export function normalizeExpiresAtMs(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  // Claude Code writes ms timestamps (~1e12+); tolerate seconds just in case.
  return raw < 1e12 ? raw * 1000 : raw;
}

export function extractClaudeCredentials(
  rawText: string,
): ExtractedClaudeCredentials {
  try {
    const parsed = JSON.parse(rawText.trim()) as ClaudeCredentialsJson;
    const tok = parsed?.claudeAiOauth?.accessToken ?? parsed?.accessToken;
    const token = typeof tok === "string" && tok.length > 0 ? tok : null;
    const expiresAtMs = normalizeExpiresAtMs(parsed?.claudeAiOauth?.expiresAt);
    return { token, expiresAtMs };
  } catch {
    const trimmed = rawText.trim();
    return {
      token: trimmed.startsWith("sk-ant-") ? trimmed : null,
      expiresAtMs: null,
    };
  }
}

export function extractClaudeCredentialToken(rawText: string): string | null {
  return extractClaudeCredentials(rawText).token;
}

export async function resolveClaudeOAuthToken(
  account: AccountSpec,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<{ token: string | null; source: string; expiresAtMs: number | null }> {
  const envToken =
    account.env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken) {
    const creds = extractClaudeCredentials(envToken);
    if (creds.token) {
      return {
        token: creds.token,
        source: "env:CLAUDE_CODE_OAUTH_TOKEN",
        expiresAtMs: creds.expiresAtMs,
      };
    }
  }

  const configDir = resolve(
    expandTilde(
      account.env.CLAUDE_CONFIG_DIR ??
        account.profile_dir ??
        join(home, ".claude"),
      home,
    ),
  );

  const credFile = join(configDir, ".credentials.json");
  if (existsSync(credFile)) {
    const creds = extractClaudeCredentials(readFileSync(credFile, "utf8"));
    if (creds.token) {
      return {
        token: creds.token,
        source: `file:${credFile}`,
        expiresAtMs: creds.expiresAtMs,
      };
    }
  }

  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(configDir, home);
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        { timeout: 4000 },
      );
      const creds = extractClaudeCredentials(stdout);
      if (creds.token) {
        return {
          token: creds.token,
          source: `keychain:${service}`,
          expiresAtMs: creds.expiresAtMs,
        };
      }
    } catch {
      // Keychain entry missing for this profile
    }
  }

  return { token: null, source: `missing(${configDir})`, expiresAtMs: null };
}

const KNOWN_CLAUDE_BUCKETS: Array<{
  jsonKey: string;
  canonicalId: string;
  durationHours: number;
  alwaysRegister: boolean;
}> = [
  { jsonKey: "five_hour", canonicalId: "5h", durationHours: 5, alwaysRegister: true },
  { jsonKey: "seven_day", canonicalId: "7d", durationHours: 168, alwaysRegister: true },
  { jsonKey: "seven_day_fable", canonicalId: "7d-fable", durationHours: 168, alwaysRegister: false },
  { jsonKey: "seven_day_opus", canonicalId: "7d-opus", durationHours: 168, alwaysRegister: false },
  { jsonKey: "seven_day_sonnet", canonicalId: "7d-sonnet", durationHours: 168, alwaysRegister: false },
];

export function parseAnthropicUsageBody(
  body: AnthropicUsageResponse,
  account: AccountSpec,
): {
  readings: CollectedWindowReading[];
  discovered: DiscoveredWindowMeta[];
  extraUsageEnabled: boolean | null;
} {
  const extraUsageEnabled =
    typeof body.extra_usage?.is_enabled === "boolean"
      ? body.extra_usage.is_enabled
      : null;

  const normalizedBuckets = new Map<
    string,
    { util: number; resetsAtMs: number | null; rawPct: number; durationHours: number }
  >();
  const discovered: DiscoveredWindowMeta[] = [];

  for (const def of KNOWN_CLAUDE_BUCKETS) {
    const rawVal = body[def.jsonKey] as AnthropicWindowPayload | null | undefined;
    if (rawVal === undefined) continue;
    if (rawVal === null) {
      normalizedBuckets.set(def.canonicalId, {
        util: 0,
        resetsAtMs: null,
        rawPct: 0,
        durationHours: def.durationHours,
      });
      if (def.alwaysRegister) {
        discovered.push({
          id: def.canonicalId,
          duration_hours: def.durationHours,
          utilization: 0,
          resets_at_ms: null,
          always_register: true,
        });
      }
      continue;
    }

    const rawPct = Number(rawVal.utilization ?? 0);
    const util = Math.max(0, rawPct / 100.0);
    const parsedReset = rawVal.resets_at ? Date.parse(rawVal.resets_at) : NaN;
    const resetsAtMs =
      Number.isNaN(parsedReset) || parsedReset <= 0 ? null : parsedReset;

    normalizedBuckets.set(def.canonicalId, {
      util,
      resetsAtMs,
      rawPct,
      durationHours: def.durationHours,
    });
    normalizedBuckets.set(def.jsonKey, {
      util,
      resetsAtMs,
      rawPct,
      durationHours: def.durationHours,
    });
    discovered.push({
      id: def.canonicalId,
      duration_hours: def.durationHours,
      utilization: util,
      resets_at_ms: resetsAtMs,
      always_register: true,
    });
  }

  // Emit readings for all configured windows PLUS any active discovered sub-windows
  const targetWinIds = new Set<string>([
    ...account.windows.map((w) => w.id),
    ...discovered.map((d) => d.id),
  ]);

  const readings: CollectedWindowReading[] = [];
  for (const wid of targetWinIds) {
    const b = normalizedBuckets.get(wid);
    if (!b) {
      readings.push({
        window_id: wid,
        status: "parse_err",
        utilization: 0,
        resets_at_ms: null,
        error_msg: `Window "${wid}" not present in Claude OAuth usage response`,
      });
      continue;
    }
    readings.push({
      window_id: wid,
      status: "ok",
      utilization: b.util,
      resets_at_ms: b.resetsAtMs,
      duration_hours_hint: b.durationHours,
      raw_used: b.rawPct,
      raw_limit: 100,
    });
  }

  return { readings, discovered, extraUsageEnabled };
}

async function extractAnthropicErrorDetail(res: Response): Promise<string | null> {
  try {
    const text = (await res.text()).trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: unknown };
        message?: unknown;
      };
      const msg =
        typeof parsed?.error?.message === "string"
          ? parsed.error.message
          : typeof parsed?.message === "string"
            ? parsed.message
            : null;
      if (msg) return msg.trim().slice(0, 160);
    } catch {
      // Non-JSON response body
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchClaudeUsage(
  token: string,
  url: string,
  timeoutMs: number,
): Promise<Response> {
  return await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
      "User-Agent": "hungry-agents/0.4.0",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function collectClaudeQuota(
  account: AccountSpec,
): Promise<CollectorRunResult> {
  const start = Date.now();
  let { token, source, expiresAtMs } = await resolveClaudeOAuthToken(account);
  if (!token) {
    return {
      account_id: account.id,
      ok: false,
      status: "auth_err",
      latency_ms: Date.now() - start,
      error_msg: `No Claude OAuth credentials found for "${account.id}" (${source}) — run "hungry-agents login ${account.id}"`,
      readings: [],
    };
  }

  if (oauthNeedsRefresh(expiresAtMs)) {
    try {
      await ensureClaudeOAuthFresh(account);
      const reread = await resolveClaudeOAuthToken(account);
      token = reread.token ?? token;
      source = reread.source;
      expiresAtMs = reread.expiresAtMs;
    } catch {
      // Probe with the current token; 401 path may force-refresh once.
    }
  }

  const baseUrl =
    account.collector_options.base_url ?? "https://api.anthropic.com";
  const url = `${baseUrl.replace(/\/$/, "")}/api/oauth/usage`;
  const timeoutMs = account.collector_options.timeout_ms ?? 10000;

  try {
    let res = await fetchClaudeUsage(token, url, timeoutMs);

    if (res.status === 401 || res.status === 403) {
      const tokenBeforeRecovery = token;
      try {
        await ensureClaudeOAuthFresh(account, { force: true });
        const reread = await resolveClaudeOAuthToken(account);
        if (reread.token) {
          token = reread.token;
          source = reread.source;
          expiresAtMs = reread.expiresAtMs;
        }
        if (token && token !== tokenBeforeRecovery) {
          res = await fetchClaudeUsage(token, url, timeoutMs);
        }
      } catch {
        // Report the original auth failure below.
      }
    }

    const latency = Date.now() - start;
    if (res.status === 401 || res.status === 403) {
      const apiDetail = await extractAnthropicErrorDetail(res);
      const tokenExpired = expiresAtMs !== null && expiresAtMs <= Date.now();
      const headline = tokenExpired
        ? `Claude OAuth token expired (HTTP ${res.status})`
        : `Claude OAuth token rejected (HTTP ${res.status})`;
      const detailSuffix = apiDetail ? `: ${apiDetail}` : "";
      return {
        account_id: account.id,
        ok: false,
        status: "auth_err",
        latency_ms: latency,
        error_msg: `${headline}${detailSuffix} — run "hungry-agents login ${account.id}"`,
        readings: [],
        debug_payload: {
          token_source: source,
          expires_at_ms: expiresAtMs,
          token_expired: tokenExpired,
          http_status: res.status,
          api_detail: apiDetail,
        },
      };
    }
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfterMs(res.headers);
      const apiDetail = await extractAnthropicErrorDetail(res);
      const detailSuffix = apiDetail ? `: ${apiDetail}` : "";
      return {
        account_id: account.id,
        ok: false,
        status: "rate_limited",
        latency_ms: latency,
        retry_after_ms: retryAfterMs,
        error_msg: `Anthropic usage endpoint returned HTTP 429${detailSuffix}`,
        readings: [],
        debug_payload: {
          token_source: source,
          http_status: 429,
          retry_after_ms: retryAfterMs,
          api_detail: apiDetail,
        },
      };
    }
    if (!res.ok) {
      return {
        account_id: account.id,
        ok: false,
        status: "unreachable",
        latency_ms: latency,
        error_msg: `Anthropic usage endpoint returned HTTP ${res.status}`,
        readings: [],
      };
    }

    const body = (await res.json()) as AnthropicUsageResponse;
    const { readings, discovered, extraUsageEnabled } = parseAnthropicUsageBody(
      body,
      account,
    );

    const allOk = readings.every((r) => r.status === "ok");
    const firstErr = readings.find((r) => r.status !== "ok");
    return {
      account_id: account.id,
      ok: allOk,
      status: (allOk ? "ok" : firstErr?.status ?? "parse_err") as ProbeStatus,
      latency_ms: latency,
      error_msg: firstErr?.error_msg ?? null,
      extra_usage_enabled: extraUsageEnabled,
      discovered_windows: discovered,
      readings,
      debug_payload: {
        token_source: source,
        extra_usage_enabled: extraUsageEnabled,
        discovered_windows: discovered.map((d) => d.id),
      },
    };
  } catch (err) {
    return {
      account_id: account.id,
      ok: false,
      status: "unreachable",
      latency_ms: Date.now() - start,
      error_msg: err instanceof Error ? err.message : String(err),
      readings: [],
    };
  }
}
