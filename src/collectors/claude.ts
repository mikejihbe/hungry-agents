import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expandTilde } from "../paths.js";
import { AccountSpec, ProbeStatus } from "../types.js";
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

export function extractClaudeCredentialToken(rawText: string): string | null {
  try {
    const parsed = JSON.parse(rawText.trim()) as ClaudeCredentialsJson;
    const tok = parsed?.claudeAiOauth?.accessToken ?? parsed?.accessToken;
    return typeof tok === "string" && tok.length > 0 ? tok : null;
  } catch {
    const trimmed = rawText.trim();
    return trimmed.startsWith("sk-ant-") ? trimmed : null;
  }
}

export async function resolveClaudeOAuthToken(
  account: AccountSpec,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<{ token: string | null; source: string }> {
  const envToken =
    account.env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken) {
    const tok = extractClaudeCredentialToken(envToken);
    if (tok) return { token: tok, source: "env:CLAUDE_CODE_OAUTH_TOKEN" };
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
    const tok = extractClaudeCredentialToken(readFileSync(credFile, "utf8"));
    if (tok) return { token: tok, source: `file:${credFile}` };
  }

  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(configDir, home);
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        { timeout: 4000 },
      );
      const tok = extractClaudeCredentialToken(stdout);
      if (tok) return { token: tok, source: `keychain:${service}` };
    } catch {
      // Keychain entry missing for this profile
    }
  }

  return { token: null, source: `missing(${configDir})` };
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

export async function collectClaudeQuota(
  account: AccountSpec,
): Promise<CollectorRunResult> {
  const start = Date.now();
  const { token, source } = await resolveClaudeOAuthToken(account);
  if (!token) {
    return {
      account_id: account.id,
      ok: false,
      status: "auth_err",
      latency_ms: Date.now() - start,
      error_msg: `No Claude OAuth credentials for "${account.id}" (${source}). Run: hungry-agents login claude ${account.id.split(":")[1] ?? ""}`.trim(),
      readings: [],
    };
  }

  const baseUrl =
    account.collector_options.base_url ?? "https://api.anthropic.com";
  const url = `${baseUrl.replace(/\/$/, "")}/api/oauth/usage`;
  const timeoutMs = account.collector_options.timeout_ms ?? 10000;

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
        "User-Agent": "hungry-agents/0.1.0",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    const latency = Date.now() - start;
    if (res.status === 401 || res.status === 403) {
      return {
        account_id: account.id,
        ok: false,
        status: "auth_err",
        latency_ms: latency,
        error_msg: `Anthropic usage endpoint returned HTTP ${res.status}`,
        readings: [],
      };
    }
    if (res.status === 429) {
      return {
        account_id: account.id,
        ok: false,
        status: "rate_limited",
        latency_ms: latency,
        error_msg: `Anthropic usage endpoint returned HTTP 429`,
        readings: [],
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
