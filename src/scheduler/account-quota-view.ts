import { isOverageSpendState } from "../overage/classify.js";
import {
  AccountRateLimitState,
  AccountSpec,
  DefaultsConfig,
  StoredWindowQuote,
  WindowEvaluation,
  WindowSpec,
} from "../types.js";
import {
  ComputedTiming,
  computeCorridorCeiling,
  computeWindowTiming,
} from "./window-math.js";
import { StoreEvaluationContext } from "./evaluation-context.js";

export interface AccountQuotaView {
  windows: WindowEvaluation[];
  inOverageSpendState: boolean;
  /** True when an included_only account must not route on stale/bad probes. */
  probeFailClosed: boolean;
  /** Non-null when the usage probe endpoint hit HTTP 429 and has not yet refreshed. */
  rateLimit: AccountRateLimitState | null;
  /** Epoch ms until which a direct harness over-quota signal blocks paid-overage routing. */
  quotaExhaustedUntilMs: number | null;
}

interface WindowEligibility {
  eligible: boolean;
  disqualifyReason?: string;
}

interface WindowVerdict extends WindowEligibility {
  probedUtilization: number;
  probeAgeSec: number | null;
  probeStatus: WindowEvaluation["probe_status"];
}

function buildWindowEvaluation(
  spec: WindowSpec,
  timing: ComputedTiming,
  corridorCeiling: number,
  optimisticDelta: number,
  verdict: WindowVerdict,
): WindowEvaluation {
  const evaluation: WindowEvaluation = {
    window_id: spec.id,
    probed_utilization: verdict.probedUtilization,
    optimistic_delta: optimisticDelta,
    effective_utilization: verdict.probedUtilization + optimisticDelta,
    corridor_ceiling: corridorCeiling,
    hard_limit: spec.hard_limit,
    target: spec.target,
    resets_at_ms: timing.resetsAtMs,
    remaining_hours: timing.remainingHours,
    elapsed_fraction: timing.elapsedFraction,
    probe_age_sec: verdict.probeAgeSec,
    probe_status: verdict.probeStatus,
    eligible: verdict.eligible,
  };
  if (verdict.disqualifyReason !== undefined) {
    evaluation.disqualify_reason = verdict.disqualifyReason;
  }
  return evaluation;
}

function formatDurationShort(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1).replace(/\.0$/, "")}h`;
  return `${(s / 86400).toFixed(1).replace(/\.0$/, "")}d`;
}

function formatProbeFailureReason(
  account: AccountSpec,
  quote: StoredWindowQuote,
): string {
  const detail = quote.error_msg?.trim() || "";
  switch (quote.status) {
    case "auth_err": {
      const loginHint = `run "hungry-agents login ${account.id}"`;
      if (!detail) {
        return `auth error — ${loginHint}`;
      }
      if (/hungry-agents login/i.test(detail)) {
        return `auth error: ${detail}`;
      }
      return `auth error: ${detail} — ${loginHint}`;
    }
    case "rate_limited":
      return detail ? `probe rate-limited: ${detail}` : "probe rate-limited";
    case "unreachable":
      return detail ? `probe unreachable: ${detail}` : "probe unreachable";
    case "parse_err":
      return detail ? `probe parse error: ${detail}` : "probe parse error";
    default:
      return detail
        ? `probe failed (${quote.status}): ${detail}`
        : `probe failed (${quote.status})`;
  }
}

function evaluateWindowWithoutProbe(
  spec: WindowSpec,
  account: AccountSpec,
  nowMs: number,
  quote: StoredWindowQuote | null,
  optimisticDelta: number,
): WindowEvaluation {
  const timing = computeWindowTiming(spec, nowMs, null, null);
  const corridorCeiling = computeCorridorCeiling(spec, timing.elapsedFraction);
  const build = (verdict: WindowVerdict): WindowEvaluation =>
    buildWindowEvaluation(
      spec,
      timing,
      corridorCeiling,
      optimisticDelta,
      verdict,
    );

  if (quote) {
    return build({
      probedUtilization: 0,
      probeAgeSec: Math.max(0, (nowMs - quote.probed_at_ms) / 1000),
      probeStatus: quote.status,
      eligible: false,
      disqualifyReason: formatProbeFailureReason(account, quote),
    });
  }

  if (account.collector !== "manual") {
    return build({
      probedUtilization: 0,
      probeAgeSec: null,
      probeStatus: "missing",
      eligible: false,
      disqualifyReason: `no quota snapshot yet — run "hungry-agents probe"`,
    });
  }

  if (account.included_only) {
    return build({
      probedUtilization: 0,
      probeAgeSec: null,
      probeStatus: "missing",
      eligible: false,
      disqualifyReason: `no quota snapshot yet (included-only requires a recorded reading — run "hungry-agents set-quota ${account.id} ${spec.id} <pct>")`,
    });
  }

  const eligible =
    optimisticDelta < corridorCeiling && optimisticDelta < spec.hard_limit;
  return build({
    probedUtilization: 0,
    probeAgeSec: null,
    probeStatus: "missing",
    eligible,
    disqualifyReason: eligible
      ? undefined
      : `at ${(optimisticDelta * 100).toFixed(1)}% >= ceiling ${(corridorCeiling * 100).toFixed(1)}%`,
  });
}

function evaluateWindowWithBaseline(params: {
  spec: WindowSpec;
  account: AccountSpec;
  defaults: DefaultsConfig;
  probedAtMs: number | null;
  probedResetsAtMs: number | null;
  rawUtilization: number;
  probeStatus: WindowEvaluation["probe_status"];
  nowMs: number;
  ctx: StoreEvaluationContext;
  allowStaleWhileRateLimited: boolean;
}): WindowEvaluation {
  const {
    spec,
    account,
    defaults,
    probedAtMs,
    probedResetsAtMs,
    rawUtilization,
    probeStatus,
    nowMs,
    ctx,
    allowStaleWhileRateLimited,
  } = params;
  const probeAgeSec =
    probedAtMs !== null ? Math.max(0, (nowMs - probedAtMs) / 1000) : null;
  const timing = computeWindowTiming(spec, nowMs, probedAtMs, probedResetsAtMs);
  const corridorCeiling = computeCorridorCeiling(spec, timing.elapsedFraction);
  const probedUtilization = timing.rolledOverSinceProbe ? 0 : rawUtilization;

  const durationMs = spec.duration_hours * 3_600_000;
  const windowLookbackStartMs =
    spec.kind === "calendar"
      ? timing.windowStartMs
      : Math.max(0, nowMs - durationMs);
  const sinceMs =
    probedAtMs !== null
      ? timing.rolledOverSinceProbe
        ? Math.max(probedAtMs, timing.windowStartMs, windowLookbackStartMs)
        : probedAtMs
      : windowLookbackStartMs;
  const optimisticDelta = ctx.optimisticDelta(account.id, spec.id, sinceMs);
  const effectiveUtilization = probedUtilization + optimisticDelta;

  const build = (verdict: WindowEligibility): WindowEvaluation =>
    buildWindowEvaluation(spec, timing, corridorCeiling, optimisticDelta, {
      probedUtilization,
      probeAgeSec,
      probeStatus,
      ...verdict,
    });

  if (
    account.included_only &&
    !allowStaleWhileRateLimited &&
    probeAgeSec !== null &&
    probeAgeSec > defaults.max_probe_staleness_sec
  ) {
    return build({
      eligible: false,
      disqualifyReason: `stale probe (${formatDurationShort(probeAgeSec)} old; max ${formatDurationShort(defaults.max_probe_staleness_sec)} for included-only) — run "hungry-agents probe"`,
    });
  }

  if (effectiveUtilization >= spec.hard_limit) {
    return build({
      eligible: false,
      disqualifyReason: `window "${spec.id}" at ${(effectiveUtilization * 100).toFixed(1)}% >= hard limit ${(spec.hard_limit * 100).toFixed(1)}%`,
    });
  }

  if (effectiveUtilization >= corridorCeiling) {
    return build({
      eligible: false,
      disqualifyReason: `window "${spec.id}" at ${(effectiveUtilization * 100).toFixed(1)}% >= pace corridor ${(corridorCeiling * 100).toFixed(1)}% (elapsed ${(timing.elapsedFraction * 100).toFixed(0)}%)`,
    });
  }

  return build({ eligible: true });
}

export function evaluateAccountQuota(
  account: AccountSpec,
  defaults: DefaultsConfig,
  ctx: StoreEvaluationContext,
  nowMs: number,
  filterWindowIds?: string[],
): AccountQuotaView {
  const activeSpecs = filterWindowIds
    ? account.windows.filter((w) => filterWindowIds.includes(w.id))
    : account.windows;

  const quotaFile = ctx.quotaFile(account.id);
  const rateLimit = quotaFile?.rate_limit ?? null;
  const accountProbeThrottled =
    rateLimit !== null ||
    activeSpecs.some(
      (s) => ctx.windowQuote(account.id, s.id)?.status === "rate_limited",
    );

  const windows: WindowEvaluation[] = activeSpecs.map((spec) => {
    const quote = ctx.windowQuote(account.id, spec.id);
    if (quote && quote.status === "ok") {
      return evaluateWindowWithBaseline({
        spec,
        account,
        defaults,
        probedAtMs: quote.probed_at_ms,
        probedResetsAtMs: quote.resets_at_ms,
        rawUtilization: quote.utilization,
        probeStatus: "ok",
        nowMs,
        ctx,
        allowStaleWhileRateLimited: accountProbeThrottled,
      });
    }

    if (
      accountProbeThrottled &&
      (!quote || quote.status === "rate_limited")
    ) {
      // Assume prior state (or 0 if unprobed before HTTP 429) and continue estimating
      // usage from recorded lease turns instead of failing closed.
      const hasPriorBaseline = Boolean(
        quote && (quote.utilization > 0 || quote.resets_at_ms !== null),
      );
      return evaluateWindowWithBaseline({
        spec,
        account,
        defaults,
        probedAtMs: hasPriorBaseline && quote ? quote.probed_at_ms : null,
        probedResetsAtMs: quote?.resets_at_ms ?? null,
        rawUtilization: quote?.utilization ?? 0,
        probeStatus: "rate_limited",
        nowMs,
        ctx,
        allowStaleWhileRateLimited: true,
      });
    }

    const optimisticDelta = ctx.optimisticDelta(account.id, spec.id, 0);
    return evaluateWindowWithoutProbe(
      spec,
      account,
      nowMs,
      quote,
      optimisticDelta,
    );
  });

  const probeFailClosed =
    account.included_only &&
    windows.some((w) => {
      if (w.probe_status === "ok") {
        return (
          !accountProbeThrottled &&
          w.probe_age_sec !== null &&
          w.probe_age_sec > defaults.max_probe_staleness_sec
        );
      }
      if (w.probe_status === "rate_limited" && accountProbeThrottled) {
        return false;
      }
      return true;
    });

  return {
    windows,
    inOverageSpendState: isOverageSpendState(windows),
    probeFailClosed,
    rateLimit,
    quotaExhaustedUntilMs: quotaFile?.quota_exhausted_until_ms ?? null,
  };
}