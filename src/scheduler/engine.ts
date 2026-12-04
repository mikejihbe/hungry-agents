import { accountMaxOverageUsd } from "../overage/account.js";
import { isOverageSpendState } from "../overage/classify.js";
import { loadOverageLedger } from "../overage/ledger.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  AccountSpec,
  CandidateEvaluation,
  CapabilityTier,
  DefaultsConfig,
  HarnessId,
  HungryConfig,
  RoutingResult,
  WindowEvaluation,
  WindowSpec,
} from "../types.js";

const HOUR_MS = 3600 * 1000;
const MIN_REMAINING_HOURS = 0.25;
const MIN_CACHE_STICKY_HEADROOM = 0.03;
const FULL_WARM_CACHE_TOKENS = 80_000;

export interface ComputedTiming {
  windowStartMs: number;
  resetsAtMs: number;
  remainingHours: number;
  elapsedFraction: number;
  rolledOverSinceProbe: boolean;
}

export function computeWindowTiming(
  spec: WindowSpec,
  nowMs: number,
  probedAtMs: number | null,
  probedResetsAtMs: number | null,
): ComputedTiming {
  const durationMs = spec.duration_hours * HOUR_MS;

  if (spec.kind === "calendar") {
    const anchorMs = Date.parse(spec.anchor_iso!);
    const periodIndex = Math.floor((nowMs - anchorMs) / durationMs);
    const windowStartMs = anchorMs + periodIndex * durationMs;
    const resetsAtMs = windowStartMs + durationMs;
    const remainingMs = Math.max(0, resetsAtMs - nowMs);
    const elapsedFraction = Math.min(
      1,
      Math.max(0, (nowMs - windowStartMs) / durationMs),
    );
    const rolledOverSinceProbe =
      probedAtMs !== null && probedAtMs < windowStartMs;
    return {
      windowStartMs,
      resetsAtMs,
      remainingHours: remainingMs / HOUR_MS,
      elapsedFraction,
      rolledOverSinceProbe,
    };
  }

  if (probedResetsAtMs === null || probedResetsAtMs <= 0) {
    const resetsAtMs = nowMs + durationMs;
    return {
      windowStartMs: nowMs,
      resetsAtMs,
      remainingHours: spec.duration_hours,
      elapsedFraction: 0,
      rolledOverSinceProbe: false,
    };
  }

  if (probedResetsAtMs <= nowMs) {
    const resetsAtMs = nowMs + durationMs;
    return {
      windowStartMs: probedResetsAtMs,
      resetsAtMs,
      remainingHours: spec.duration_hours,
      elapsedFraction: 0,
      rolledOverSinceProbe: true,
    };
  }

  const boundedRemainingMs = Math.min(durationMs, probedResetsAtMs - nowMs);
  const windowStartMs = probedResetsAtMs - durationMs;
  const elapsedFraction = Math.min(
    1,
    Math.max(0, 1 - boundedRemainingMs / durationMs),
  );
  return {
    windowStartMs,
    resetsAtMs: probedResetsAtMs,
    remainingHours: boundedRemainingMs / HOUR_MS,
    elapsedFraction,
    rolledOverSinceProbe: false,
  };
}

export function computeCorridorCeiling(
  spec: WindowSpec,
  elapsedFraction: number,
): number {
  if (spec.pacing === "none") {
    return spec.hard_limit;
  }
  const linearPlusBurst = spec.target * elapsedFraction + spec.burst_allowance;
  return Math.min(spec.hard_limit, linearPlusBurst);
}

/**
 * Feature #3 (inspired by QuotaMax): Computes prompt-cache stickiness bonus scaled by
 * warm cached tokens (`0..80k+`) and time remaining before the 5-minute provider cache TTL expires.
 * Returns 0 once the cache TTL has expired (`idleMs > cacheTtlMs`).
 */
export function computeCacheStickinessBonus(params: {
  cachedTokens: number;
  idleMs: number;
  cacheTtlMs: number;
  maxBonus: number;
}): number {
  if (
    params.cacheTtlMs <= 0 ||
    params.maxBonus <= 0 ||
    params.cachedTokens <= 0 ||
    params.idleMs > params.cacheTtlMs
  ) {
    return 0;
  }
  const tokenFactor = Math.min(1.0, params.cachedTokens / FULL_WARM_CACHE_TOKENS);
  const freshnessFactor = 1.0 - 0.5 * (params.idleMs / params.cacheTtlMs);
  return params.maxBonus * tokenFactor * freshnessFactor;
}

export function evaluateAccountWindows(
  account: AccountSpec,
  defaults: DefaultsConfig,
  store: FsStateStore,
  nowMs: number,
  filterWindowIds?: string[],
): WindowEvaluation[] {
  const activeSpecs = filterWindowIds
    ? account.windows.filter((w) => filterWindowIds.includes(w.id))
    : account.windows;

  return activeSpecs.map((spec) => {
    const quote = store.getWindowQuote(account.id, spec.id);
    const probedAtForDelta = quote && quote.status === "ok" ? quote.probed_at_ms : 0;
    const optimisticDelta = store.getOptimisticDelta(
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
}

export interface SelectAccountOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  worktreePath?: string;
  nowMs?: number;
}

export function selectAccount(
  config: HungryConfig,
  store: FsStateStore,
  options: SelectAccountOptions = {},
): RoutingResult {
  const nowMs = options.nowMs ?? Date.now();
  const tier = options.tier ?? config.defaults.default_tier;
  const reqCli = options.cli;
  const cacheTtlMs = config.defaults.cache_ttl_sec * 1000;

  store.reapDeadLeases(nowMs);

  const warmCache = options.worktreePath
    ? store.getWarmCacheContextForWorktree({
        worktreePath: options.worktreePath,
        nowMs,
        cacheTtlMs,
        cli: reqCli,
      })
    : null;

  const candidates: CandidateEvaluation[] = [];

  for (const account of config.accounts) {
    if (!account.enabled) continue;
    if (reqCli && account.cli !== reqCli) continue;

    const modelSpec = account.models[tier];
    if (!modelSpec) continue;

    const activeLeases = store.getActiveLeases(account.id).length;
    const isWarmAccount = warmCache?.accountId === account.id;
    const warmTokens = isWarmAccount ? warmCache!.cachedTokens : 0;
    const rawCacheBonus = isWarmAccount
      ? computeCacheStickinessBonus({
          cachedTokens: warmTokens,
          idleMs: warmCache!.idleMs,
          cacheTtlMs,
          maxBonus: config.defaults.max_cache_stickiness_bonus,
        })
      : 0;

    if (
      account.max_concurrency !== undefined &&
      activeLeases >= account.max_concurrency
    ) {
      const windows = evaluateAccountWindows(
        account,
        config.defaults,
        store,
        nowMs,
        modelSpec.windows,
      );
      candidates.push({
        account_id: account.id,
        cli: account.cli,
        role: modelSpec.role,
        tier,
        model_spec: modelSpec,
        active_leases: activeLeases,
        max_concurrency: account.max_concurrency,
        warm_cache_tokens: warmTokens,
        cache_stickiness_bonus: 0,
        eligible: false,
        disqualify_reason: `active leases (${activeLeases}) >= max_concurrency (${account.max_concurrency})`,
        score: -1,
        max_window_ratio: 1,
        windows,
      });
      continue;
    }

    if (account.windows.length === 0) {
      if (account.collector === "local-http") {
        const healthSnap = store.getWindowQuote(account.id, "__health__");
        if (!healthSnap || healthSnap.status !== "ok") {
          candidates.push({
            account_id: account.id,
            cli: account.cli,
            role: modelSpec.role,
            tier,
            model_spec: modelSpec,
            active_leases: activeLeases,
            max_concurrency: account.max_concurrency ?? null,
            warm_cache_tokens: warmTokens,
            cache_stickiness_bonus: 0,
            eligible: false,
            disqualify_reason: healthSnap
              ? `local server unhealthy (${healthSnap.status}: ${healthSnap.error_msg ?? "unreachable"})`
              : `local server unprobed (run "hungry-agents probe")`,
            score: -1,
            max_window_ratio: 0,
            windows: [],
          });
          continue;
        }
      }

      const freeRatio = account.max_concurrency
        ? (account.max_concurrency - activeLeases) / account.max_concurrency
        : 1.0;
      candidates.push({
        account_id: account.id,
        cli: account.cli,
        role: modelSpec.role,
        tier,
        model_spec: modelSpec,
        active_leases: activeLeases,
        max_concurrency: account.max_concurrency ?? null,
        warm_cache_tokens: warmTokens,
        cache_stickiness_bonus: rawCacheBonus,
        eligible: true,
        score: freeRatio + rawCacheBonus,
        max_window_ratio: 0,
        windows: [],
      });
      continue;
    }

    const windows = evaluateAccountWindows(
      account,
      config.defaults,
      store,
      nowMs,
      modelSpec.windows,
    );
    const failedWin = windows.find((w) => !w.eligible);
    const maxWindowRatio = windows.reduce(
      (acc, w) => Math.max(acc, w.effective_utilization / w.hard_limit),
      0,
    );

    if (failedWin) {
      candidates.push({
        account_id: account.id,
        cli: account.cli,
        role: modelSpec.role,
        tier,
        model_spec: modelSpec,
        active_leases: activeLeases,
        max_concurrency: account.max_concurrency ?? null,
        warm_cache_tokens: warmTokens,
        cache_stickiness_bonus: 0,
        eligible: false,
        disqualify_reason: failedWin.disqualify_reason,
        score: -1,
        max_window_ratio: maxWindowRatio,
        windows,
      });
      continue;
    }

    const usableHeadroom = windows.reduce(
      (minH, w) => Math.min(minH, w.corridor_ceiling - w.effective_utilization),
      1.0,
    );
    const soonestResetHours = windows.reduce(
      (minT, w) => Math.min(minT, Math.max(MIN_REMAINING_HOURS, w.remaining_hours)),
      Number.POSITIVE_INFINITY,
    );

    const expiringVelocity = usableHeadroom / soonestResetHours;
    const appliedCacheBonus =
      usableHeadroom >= MIN_CACHE_STICKY_HEADROOM ? rawCacheBonus : 0;

    candidates.push({
      account_id: account.id,
      cli: account.cli,
      role: modelSpec.role,
      tier,
      model_spec: modelSpec,
      active_leases: activeLeases,
      max_concurrency: account.max_concurrency ?? null,
      warm_cache_tokens: warmTokens,
      cache_stickiness_bonus: appliedCacheBonus,
      eligible: true,
      score: expiringVelocity + appliedCacheBonus,
      max_window_ratio: maxWindowRatio,
      windows,
    });
  }

  const eligiblePrimary = candidates
    .filter((c) => c.eligible && c.role === "primary")
    .sort((a, b) => b.score - a.score);
  const eligibleOverflow = candidates
    .filter((c) => c.eligible && c.role === "overflow")
    .sort((a, b) => b.score - a.score);

  let chosen = eligiblePrimary[0] ?? eligibleOverflow[0] ?? null;
  let usedOverflow = eligiblePrimary.length === 0 && chosen !== null;
  let usedPaidOverageFallback = false;

  if (!chosen) {
    const overageCandidates: CandidateEvaluation[] = [];
    for (const account of config.accounts) {
      if (!account.enabled) continue;
      if (reqCli && account.cli !== reqCli) continue;
      const cap = accountMaxOverageUsd(account);
      if (cap === null) continue;
      const modelSpec = account.models[tier];
      if (!modelSpec) continue;

      const activeLeases = store.getActiveLeases(account.id).length;
      if (
        account.max_concurrency !== undefined &&
        activeLeases >= account.max_concurrency
      ) {
        continue;
      }

      const ledger = loadOverageLedger(store.paths, account.id, nowMs);
      if (ledger.attributed_usd >= cap) continue;

      const windows = evaluateAccountWindows(
        account,
        config.defaults,
        store,
        nowMs,
        modelSpec.windows,
      );

      if (
        account.overage_capable &&
        windows.some(
          (w) =>
            w.probe_status !== "ok" ||
            (w.probe_age_sec !== null &&
              w.probe_age_sec > config.defaults.max_probe_staleness_sec),
        )
      ) {
        continue;
      }

      if (!isOverageSpendState(windows)) continue;

      const headroomUsd = cap - ledger.attributed_usd;
      overageCandidates.push({
        account_id: account.id,
        cli: account.cli,
        role: modelSpec.role,
        tier,
        model_spec: modelSpec,
        active_leases: activeLeases,
        max_concurrency: account.max_concurrency ?? null,
        warm_cache_tokens: 0,
        cache_stickiness_bonus: 0,
        eligible: true,
        score: headroomUsd,
        max_window_ratio: windows.reduce(
          (acc, w) => Math.max(acc, w.effective_utilization / w.hard_limit),
          0,
        ),
        windows,
        overage_attributed_usd: ledger.attributed_usd,
        overage_cap_usd: cap,
        paid_overage_fallback: true,
      });
    }

    overageCandidates.sort((a, b) => b.score - a.score);
    if (overageCandidates[0]) {
      chosen = overageCandidates[0];
      usedPaidOverageFallback = true;
      candidates.push(...overageCandidates);
    }
  }

  const deduped: CandidateEvaluation[] = [];
  const seen = new Set<string>();
  for (const c of [
    ...eligiblePrimary,
    ...eligibleOverflow,
    ...candidates.filter((x) => x.paid_overage_fallback),
    ...candidates.filter((x) => !x.eligible),
  ]) {
    if (seen.has(c.account_id)) continue;
    seen.add(c.account_id);
    deduped.push(c);
  }

  return {
    decided_at_ms: nowMs,
    requested_tier: tier,
    requested_cli: reqCli,
    chosen,
    used_overflow: usedOverflow,
    used_paid_overage_fallback: usedPaidOverageFallback,
    candidates: deduped,
  };
}
