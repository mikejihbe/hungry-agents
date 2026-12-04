import {
  isOverageSpendState,
} from "../overage/classify.js";
import {
  AccountSpec,
  DefaultsConfig,
  WindowEvaluation,
} from "../types.js";
import { computeCorridorCeiling, computeWindowTiming } from "./window-math.js";
import { StoreEvaluationContext } from "./evaluation-context.js";

export interface AccountQuotaView {
  windows: WindowEvaluation[];
  inOverageSpendState: boolean;
  /** True when an overage_capable account must not route on stale/bad probes. */
  probeFailClosed: boolean;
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

  const windows: WindowEvaluation[] = activeSpecs.map((spec) => {
    const quote = ctx.windowQuote(account.id, spec.id);
    const probedAtForDelta = quote && quote.status === "ok" ? quote.probed_at_ms : 0;
    const optimisticDelta = ctx.optimisticDelta(
      account.id,
      spec.id,
      probedAtForDelta,
    );

    if (!quote || quote.status !== "ok") {
      const timing = computeWindowTiming(spec, nowMs, null, null);
      const corridorCeiling = computeCorridorCeiling(
        spec,
        timing.elapsedFraction,
      );

      if (account.overage_capable) {
        const statusReason = quote
          ? `probe error (${quote.status}: ${quote.error_msg ?? "no detail"})`
          : "missing authoritative probe";
        return {
          window_id: spec.id,
          probed_utilization: 0,
          optimistic_delta: optimisticDelta,
          effective_utilization: optimisticDelta,
          corridor_ceiling: corridorCeiling,
          hard_limit: spec.hard_limit,
          target: spec.target,
          resets_at_ms: timing.resetsAtMs,
          remaining_hours: timing.remainingHours,
          elapsed_fraction: timing.elapsedFraction,
          probe_age_sec: quote ? Math.max(0, (nowMs - quote.probed_at_ms) / 1000) : null,
          probe_status: quote ? quote.status : "missing",
          eligible: false,
          disqualify_reason: `fail-closed on overage_capable account: ${statusReason}`,
        };
      }

      if (quote && quote.status !== "ok") {
        return {
          window_id: spec.id,
          probed_utilization: 0,
          optimistic_delta: optimisticDelta,
          effective_utilization: optimisticDelta,
          corridor_ceiling: corridorCeiling,
          hard_limit: spec.hard_limit,
          target: spec.target,
          resets_at_ms: timing.resetsAtMs,
          remaining_hours: timing.remainingHours,
          elapsed_fraction: timing.elapsedFraction,
          probe_age_sec: Math.max(0, (nowMs - quote.probed_at_ms) / 1000),
          probe_status: quote.status,
          eligible: false,
          disqualify_reason: `latest probe failed (${quote.status})`,
        };
      }

      if (account.collector !== "manual") {
        return {
          window_id: spec.id,
          probed_utilization: 0,
          optimistic_delta: optimisticDelta,
          effective_utilization: optimisticDelta,
          corridor_ceiling: corridorCeiling,
          hard_limit: spec.hard_limit,
          target: spec.target,
          resets_at_ms: timing.resetsAtMs,
          remaining_hours: timing.remainingHours,
          elapsed_fraction: timing.elapsedFraction,
          probe_age_sec: null,
          probe_status: "missing",
          eligible: false,
          disqualify_reason: `no quota snapshot recorded yet (run "hungry-agents probe")`,
        };
      }

      const eff = optimisticDelta;
      const eligible = eff < corridorCeiling && eff < spec.hard_limit;
      return {
        window_id: spec.id,
        probed_utilization: 0,
        optimistic_delta: optimisticDelta,
        effective_utilization: eff,
        corridor_ceiling: corridorCeiling,
        hard_limit: spec.hard_limit,
        target: spec.target,
        resets_at_ms: timing.resetsAtMs,
        remaining_hours: timing.remainingHours,
        elapsed_fraction: timing.elapsedFraction,
        probe_age_sec: null,
        probe_status: "missing",
        eligible,
        disqualify_reason: eligible
          ? undefined
          : `effective ${(eff * 100).toFixed(1)}% >= ceiling ${(corridorCeiling * 100).toFixed(1)}%`,
      };
    }

    const probeAgeSec = Math.max(0, (nowMs - quote.probed_at_ms) / 1000);
    const timing = computeWindowTiming(
      spec,
      nowMs,
      quote.probed_at_ms,
      quote.resets_at_ms,
    );
    const corridorCeiling = computeCorridorCeiling(spec, timing.elapsedFraction);
    const probedUtil = timing.rolledOverSinceProbe ? 0 : quote.utilization;
    const effectiveUtil = probedUtil + optimisticDelta;

    if (account.overage_capable && probeAgeSec > defaults.max_probe_staleness_sec) {
      return {
        window_id: spec.id,
        probed_utilization: probedUtil,
        optimistic_delta: optimisticDelta,
        effective_utilization: effectiveUtil,
        corridor_ceiling: corridorCeiling,
        hard_limit: spec.hard_limit,
        target: spec.target,
        resets_at_ms: timing.resetsAtMs,
        remaining_hours: timing.remainingHours,
        elapsed_fraction: timing.elapsedFraction,
        probe_age_sec: probeAgeSec,
        probe_status: quote.status,
        eligible: false,
        disqualify_reason: `stale probe (${Math.round(probeAgeSec)}s > ${defaults.max_probe_staleness_sec}s) on overage_capable account`,
      };
    }

    if (effectiveUtil >= spec.hard_limit) {
      return {
        window_id: spec.id,
        probed_utilization: probedUtil,
        optimistic_delta: optimisticDelta,
        effective_utilization: effectiveUtil,
        corridor_ceiling: corridorCeiling,
        hard_limit: spec.hard_limit,
        target: spec.target,
        resets_at_ms: timing.resetsAtMs,
        remaining_hours: timing.remainingHours,
        elapsed_fraction: timing.elapsedFraction,
        probe_age_sec: probeAgeSec,
        probe_status: quote.status,
        eligible: false,
        disqualify_reason: `window "${spec.id}" at ${(effectiveUtil * 100).toFixed(1)}% >= hard_limit ${(spec.hard_limit * 100).toFixed(1)}%`,
      };
    }

    if (effectiveUtil >= corridorCeiling) {
      return {
        window_id: spec.id,
        probed_utilization: probedUtil,
        optimistic_delta: optimisticDelta,
        effective_utilization: effectiveUtil,
        corridor_ceiling: corridorCeiling,
        hard_limit: spec.hard_limit,
        target: spec.target,
        resets_at_ms: timing.resetsAtMs,
        remaining_hours: timing.remainingHours,
        elapsed_fraction: timing.elapsedFraction,
        probe_age_sec: probeAgeSec,
        probe_status: quote.status,
        eligible: false,
        disqualify_reason: `window "${spec.id}" at ${(effectiveUtil * 100).toFixed(1)}% >= pace corridor ${(corridorCeiling * 100).toFixed(1)}% (elapsed ${(timing.elapsedFraction * 100).toFixed(0)}%)`,
      };
    }

    return {
      window_id: spec.id,
      probed_utilization: probedUtil,
      optimistic_delta: optimisticDelta,
      effective_utilization: effectiveUtil,
      corridor_ceiling: corridorCeiling,
      hard_limit: spec.hard_limit,
      target: spec.target,
      resets_at_ms: timing.resetsAtMs,
      remaining_hours: timing.remainingHours,
      elapsed_fraction: timing.elapsedFraction,
      probe_age_sec: probeAgeSec,
      probe_status: quote.status,
      eligible: true,
    };
  });

  const probeFailClosed =
    account.overage_capable &&
    windows.some(
      (w) =>
        w.probe_status !== "ok" ||
        (w.probe_age_sec !== null &&
          w.probe_age_sec > defaults.max_probe_staleness_sec),
    );

  return {
    windows,
    inOverageSpendState: isOverageSpendState(windows),
    probeFailClosed,
  };
}