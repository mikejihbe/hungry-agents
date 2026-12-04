import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expandTilde } from "../paths.js";
import { AccountSpec, ProbeStatus } from "../types.js";
import type { CollectedWindowReading, CollectorRunResult } from "./types.js";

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
  extra_usage?: {
    is_enabled?: boolean;
    utilization?: number | null;
  } | null;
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

function extractTokenFromJson(rawText: string): string | null {
  try {
    const parsed = JSON.parse(rawText.trim()) as ClaudeCredentialsJson;
    const tok = parsed?.claudeAiOauth?.accessToken ?? parsed?.accessToken;
    return typeof tok === "string" && tok.length > 0 ? tok : null;
  } catch {
    // Handle raw bearer token string if stored directly
    const trimmed = rawText.trim();
    return trimmed.startsWith("sk-ant-") ? trimmed : null;
  }
}

export async function resolveClaudeOAuthToken(
  account: AccountSpec,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<{ token: string | null; source: string }> {
  // 1. Explicit env override
  const envToken =
    account.env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken) {
    const tok = extractTokenFromJson(envToken);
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

  // 2. .credentials.json inside the profile's CLAUDE_CONFIG_DIR (Linux, Windows, macOS fallback)
  const credFile = join(configDir, ".credentials.json");
  if (existsSync(credFile)) {
    const tok = extractTokenFromJson(readFileSync(credFile, "utf8"));
    if (tok) return { token: tok, source: `file:${credFile}` };
  }

  // 3. macOS Keychain (derived per CLAUDE_CONFIG_DIR)
  if (platform === "darwin") {
    const service = computeClaudeKeychainServiceName(configDir, home);
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        { timeout: 4000 },
      );
      const tok = extractTokenFromJson(stdout);
      if (tok) return { token: tok, source: `keychain:${service}` };
    } catch {
      // Keychain entry does not exist for this profile yet
    }
  }

  return { token: null, source: `missing(${configDir})` };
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
      error_msg: `No Claude OAuth credentials found for "${account.id}" (${source}). Authenticate via: hungry-agents login ${account.id}`,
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
        error_msg: `Anthropic usage endpoint returned HTTP ${res.status} (re-run: hungry-agents login ${account.id})`,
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
    const bucketMap: Record<string, AnthropicWindowPayload | null | undefined> = {
      "5h": body.five_hour,
      five_hour: body.five_hour,
      "7d": body.seven_day,
      seven_day: body.seven_day,
      "7d-opus": body.seven_day_opus,
      seven_day_opus: body.seven_day_opus,
      "7d-sonnet": body.seven_day_sonnet,
      seven_day_sonnet: body.seven_day_sonnet,
    };

    const readings: CollectedWindowReading[] = [];
    for (const winSpec of account.windows) {
      const payload = bucketMap[winSpec.id];
      if (payload === undefined) {
        readings.push({
          window_id: winSpec.id,
          status: "parse_err",
          utilization: 0,
          resets_at_ms: null,
          error_msg: `Window "${winSpec.id}" not mapped in Claude OAuth usage response (supported: 5h, 7d, 7d-opus, 7d-sonnet)`,
        });
        continue;
      }

      if (payload === null) {
        // Null bucket on Anthropic means 0% consumed so far in this rolling window
        readings.push({
          window_id: winSpec.id,
          status: "ok",
          utilization: 0,
          resets_at_ms: null,
          raw_used: 0,
          raw_limit: 100,
        });
        continue;
      }

      const rawPct = Number(payload.utilization ?? 0);
      const util = Math.max(0, rawPct / 100.0);
      const parsedReset = payload.resets_at ? Date.parse(payload.resets_at) : NaN;
      const resetsAtMs =
        Number.isNaN(parsedReset) || parsedReset <= 0 ? null : parsedReset;

      readings.push({
        window_id: winSpec.id,
        status: "ok",
        utilization: util,
        resets_at_ms: resetsAtMs,
        raw_used: rawPct,
        raw_limit: 100,
      });
    }

    const allOk = readings.every((r) => r.status === "ok");
    const firstErr = readings.find((r) => r.status !== "ok");
    return {
      account_id: account.id,
      ok: allOk,
      status: (allOk ? "ok" : firstErr?.status ?? "parse_err") as ProbeStatus,
      latency_ms: latency,
      error_msg: firstErr?.error_msg ?? null,
      readings,
      debug_payload: {
        token_source: source,
        extra_usage_enabled: body.extra_usage?.is_enabled ?? null,
        buckets: {
          five_hour: body.five_hour ?? null,
          seven_day: body.seven_day ?? null,
          seven_day_opus: body.seven_day_opus ?? null,
          seven_day_sonnet: body.seven_day_sonnet ?? null,
        },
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
