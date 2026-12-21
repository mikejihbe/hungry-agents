import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { HungryPaths } from "../paths.js";
import { resolveUpstreamBinary } from "../shims/resolve-binary.js";
import { AccountSpec } from "../types.js";
import type { CollectedWindowReading, CollectorRunResult } from "./types.js";

interface JsonRpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: {
    code?: number;
    message?: string;
  };
}

interface CentValue {
  val?: unknown;
}

function centToNumber(value: unknown): number | null {
  if (value && typeof value === "object") {
    const val = (value as CentValue).val;
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return null;
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseResetsAt(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function resetsFromCreditsConfig(config: Record<string, unknown>): number | null {
  const period = config.currentPeriod as Record<string, unknown> | undefined;
  return (
    parseResetsAt(period?.end) ??
    parseResetsAt(config.billingPeriodEnd) ??
    parseResetsAt(period?.start)
  );
}

function clampFraction(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function extractGrokBillingMetrics(result: Record<string, unknown>): {
  usedFraction: number | null;
  resetsAtMs: number | null;
} {
  // Newer nested credits config (grok 1.x `_x.ai/billing`): prefer
  // creditUsagePercent (0-100), then the deprecated monthlyLimit/used cents
  // pair, then the on-demand spend ratio for unified-billing accounts.
  const config = (result.config ?? result) as Record<string, unknown>;

  const creditUsagePercent =
    toFiniteNumber(config.creditUsagePercent) ??
    toFiniteNumber(config.credit_usage_percent);
  if (creditUsagePercent !== null) {
    return {
      usedFraction: clampFraction(creditUsagePercent / 100.0),
      resetsAtMs: resetsFromCreditsConfig(config),
    };
  }

  const monthlyLimit = centToNumber(config.monthlyLimit);
  const used = centToNumber(config.used);
  if (monthlyLimit !== null && monthlyLimit > 0 && used !== null) {
    return {
      usedFraction: clampFraction(used / monthlyLimit),
      resetsAtMs: resetsFromCreditsConfig(config),
    };
  }

  const onDemandCap = centToNumber(config.onDemandCap);
  const onDemandUsed = centToNumber(config.onDemandUsed);
  if (onDemandCap !== null && onDemandCap > 0 && onDemandUsed !== null) {
    return {
      usedFraction: clampFraction(onDemandUsed / onDemandCap),
      resetsAtMs: resetsFromCreditsConfig(config),
    };
  }

  // Older flat payload: usage.totalUsed.val / monthlyLimit.val with
  // billingCycle.billingPeriodEnd as the reset.
  const usage = result.usage as Record<string, unknown> | undefined;
  const flatLimit = centToNumber(result.monthlyLimit);
  const totalUsed = centToNumber(usage?.totalUsed);
  if (flatLimit !== null && flatLimit > 0 && totalUsed !== null) {
    const cycle = result.billingCycle as Record<string, unknown> | undefined;
    return {
      usedFraction: clampFraction(totalUsed / flatLimit),
      resetsAtMs:
        parseResetsAt(cycle?.billingPeriodEnd) ??
        parseResetsAt(cycle?.billingPeriodStart),
    };
  }

  // Legacy generic shapes (CodexBar-documented `usage.primary` style).
  const primary = ((usage?.primary ?? usage?.weekly ?? usage) as Record<
    string,
    unknown
  >) ?? {};

  let usedFraction: number | null = null;
  if (typeof primary.usedPercent === "number") {
    usedFraction = primary.usedPercent / 100.0;
  } else if (typeof primary.used_percent === "number") {
    usedFraction = primary.used_percent / 100.0;
  } else if (typeof primary.utilization === "number") {
    usedFraction =
      primary.utilization > 1
        ? primary.utilization / 100.0
        : primary.utilization;
  } else if (typeof primary.remaining_fraction === "number") {
    usedFraction = 1 - primary.remaining_fraction;
  } else if (typeof primary.remainingPercent === "number") {
    usedFraction = 1 - primary.remainingPercent / 100.0;
  }

  const rawReset =
    primary.resetsAt ??
    primary.resets_at ??
    primary.resetTime ??
    primary.reset_time;
  let resetsAtMs: number | null = null;
  if (typeof rawReset === "string") {
    const parsed = Date.parse(rawReset);
    if (!Number.isNaN(parsed) && parsed > 0) resetsAtMs = parsed;
  } else if (typeof rawReset === "number" && rawReset > 0) {
    resetsAtMs = rawReset < 1e12 ? rawReset * 1000 : rawReset;
  }

  return {
    usedFraction: usedFraction === null ? null : clampFraction(usedFraction),
    resetsAtMs,
  };
}

export async function collectGrokQuota(
  account: AccountSpec,
  paths: HungryPaths,
): Promise<CollectorRunResult> {
  const start = Date.now();
  const binary =
    account.collector_options.binary ??
    resolveUpstreamBinary("grok", paths.shimsDir);

  if (!binary) {
    return {
      account_id: account.id,
      ok: false,
      status: "unreachable",
      latency_ms: Date.now() - start,
      error_msg: "grok binary not found on PATH",
      readings: [],
    };
  }

  const profileDir = account.profile_dir ?? join(paths.profilesDir, account.id);
  mkdirSync(profileDir, { recursive: true });

  // Isolate Grok auth + sessions via GROK_HOME/GROK_AUTH_PATH without
  // overriding HOME (preserving ~/.gitconfig and ~/.ssh). The unified Grok
  // Build CLI (2.x) roots its login store at $GROK_HOME/auth.json.
  const grokHome =
    account.env.GROK_HOME ?? join(profileDir, "grok");
  const profileAuth =
    account.env.GROK_AUTH_PATH ?? join(grokHome, "auth.json");
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GROK_HOME: grokHome,
    GROK_AUTH_PATH: profileAuth,
    ...account.env,
  };

  if (!existsSync(profileAuth) && !account.env.GROK_OAUTH_TOKEN && !account.env.XAI_API_KEY) {
    return {
      account_id: account.id,
      ok: false,
      status: "auth_err",
      latency_ms: Date.now() - start,
      error_msg: `No Grok credentials in isolated profile (${profileAuth}). Run: hungry-agents login ${account.id}`,
      readings: [],
    };
  }

  const sockPath = join(profileDir, `leader-probe.sock`);
  const timeoutMs = account.collector_options.timeout_ms ?? 7000;

  return await new Promise<CollectorRunResult>((resolvePromise) => {
    const child = spawn(
      binary,
      // grok 1.0.100 removed `--no-leader`; `--leader-socket` alone keeps the
      // probe off the default ~/.grok/leader.sock without colliding.
      ["agent", "stdio", "--leader-socket", sockPath],
      {
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";

    const finish = (res: CollectorRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      resolvePromise(res);
    };

    const timer = setTimeout(() => {
      finish({
        account_id: account.id,
        ok: false,
        status: "unreachable",
        latency_ms: Date.now() - start,
        error_msg: `grok agent stdio timed out after ${timeoutMs}ms`,
        readings: [],
      });
    }, timeoutMs);

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const msg = JSON.parse(trimmed) as JsonRpcResponse;
          if (msg.id === 1 && msg.result) {
            // Initialized -> request billing extension
            const billingReq = JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "_x.ai/billing",
              params: {},
            });
            child.stdin.write(billingReq + "\n");
          } else if (msg.id === 2) {
            const latency = Date.now() - start;
            if (msg.error) {
              const isUnsupported = msg.error.code === -32601;
              finish({
                account_id: account.id,
                ok: false,
                status: isUnsupported ? "unsupported" : "parse_err",
                latency_ms: latency,
                error_msg: isUnsupported
                  ? `grok billing RPC is unavailable — the unified Grok Build CLI (2.x) removed the _x.ai/billing ACP extension. Record usage manually via: hungry-agents set-quota ${account.id} <window> <pct>`
                  : `grok _x.ai/billing RPC error (${msg.error.code ?? "?"}): ${msg.error.message ?? "unknown"}. Update manually via: hungry-agents set-quota ${account.id} <window> <pct>`,
                readings: [],
                debug_payload: msg,
              });
              return;
            }
            if (msg.result) {
              const { usedFraction, resetsAtMs } = extractGrokBillingMetrics(
                msg.result,
              );
              if (usedFraction === null) {
                const tier =
                  typeof msg.result.subscription_tier === "string"
                    ? msg.result.subscription_tier
                    : null;
                const tierNote = tier
                  ? ` (subscription_tier=${tier}; free-tier accounts have no quota to pace)`
                  : "";
                finish({
                  account_id: account.id,
                  ok: false,
                  status: "parse_err",
                  latency_ms: latency,
                  error_msg: `grok _x.ai/billing response did not include recognizable usage percentage.${tierNote} Set quota manually via: hungry-agents set-quota ${account.id} <window> <pct>`,
                  readings: [],
                  debug_payload: msg.result,
                });
                return;
              }
              const clamped = Math.max(0, Math.min(1, usedFraction));
              const readings: CollectedWindowReading[] = account.windows.map(
                (w) => ({
                  window_id: w.id,
                  status: "ok",
                  utilization: clamped,
                  resets_at_ms: resetsAtMs,
                  raw_used: Number((clamped * 100).toFixed(2)),
                  raw_limit: 100,
                }),
              );
              finish({
                account_id: account.id,
                ok: true,
                status: "ok",
                latency_ms: latency,
                error_msg: null,
                readings,
                debug_payload: msg.result,
              });
              return;
            }
          }
        } catch {
          // Ignore non-JSON-RPC line
        }
      }
    });

    child.on("error", (err) => {
      finish({
        account_id: account.id,
        ok: false,
        status: "unreachable",
        latency_ms: Date.now() - start,
        error_msg: err.message,
        readings: [],
      });
    });

    child.on("close", (code) => {
      finish({
        account_id: account.id,
        ok: false,
        status: /auth|login|token/i.test(stderrBuf) ? "auth_err" : "unreachable",
        latency_ms: Date.now() - start,
        error_msg:
          stderrBuf.trim().slice(0, 240) ||
          `grok agent stdio exited early with code ${code ?? "?"}`,
        readings: [],
      });
    });

    const initReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: { name: "hungry-agents", version: "0.1.0" },
        capabilities: {},
      },
    });
    child.stdin.write(initReq + "\n");
  });
}
