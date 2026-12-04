import { StateStore } from "../db/store.js";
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
const MIN_STICKY_HEADROOM = 0.05;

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

  // Rolling window
  if (probedResetsAtMs === null || probedResetsAtMs <= 0) {
    // Unstarted rolling bucket (e.g., Antigravity returns 1970-01-01T00:00:00Z when remaining = 100%)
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
    // Previous rolling window already reset prior to nowMs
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

export function evaluateAccountWindows(
  account: AccountSpec,
  defaults: DefaultsConfig,
  store: StateStore,
  nowMs: number,
  filterWindowIds?: string[],
): WindowEvaluation[] {
  const activeSpecs = filterWindowIds
    ? account.windows.filter((w) => filterWindowIds.includes(w.id))
    : account.windows;

  return activeSpecs.map((spec) => {
    const latestAny = store.getLatestSnapshot(account.id, spec.id);
    const latestOk = store.getLatestOkSnapshot(account.id, spec.id);
    const optimisticDelta = store.getOptimisticDelta(account.id, spec.id);

    if (!latestOk) {
      const timing = computeWindowTiming(spec, nowMs, null, null);
      const corridorCeiling = computeCorridorCeiling(
        spec,
        timing.elapsedFraction,
      );

      if (account.overage_capable) {
        const statusReason = latestAny
          ? `probe error (${latestAny.status}: ${latestAny.error_msg ?? "no detail"})`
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
          probe_age_sec: null,
          probe_status: latestAny ? latestAny.status : "missing",
          eligible: false,
          disqualify_reason: `fail-closed on overage_capable account: ${statusReason}`,
        };
      }

      if (latestAny && latestAny.status !== "ok") {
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
          probe_age_sec: Math.max(0, (nowMs - latestAny.probed_at_ms) / 1000),
          probe_status: latestAny.status,
          eligible: false,
          disqualify_reason: `latest probe failed (${latestAny.status})`,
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

      // Manual collector with no snapshot starts at 0% + optimistic delta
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

    const probeAgeSec = Math.max(0, (nowMs - latestOk.probed_at_ms) / 1000);
    const timing = computeWindowTiming(
      spec,
      nowMs,
      latestOk.probed_at_ms,
      latestOk.resets_at_ms,
    );
    const corridorCeiling = computeCorridorCeiling(spec, timing.elapsedFraction);
    const probedUtil = timing.rolledOverSinceProbe ? 0 : latestOk.utilization;
    const effectiveUtil = probedUtil + optimisticDelta;

    // Fail-closed staleness guard on overage-capable accounts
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
        probe_status: latestAny ? latestAny.status : latestOk.status,
        eligible: false,
        disqualify_reason: `stale probe (${Math.round(probeAgeSec)}s > ${defaults.max_probe_staleness_sec}s) on overage_capable account`,
      };
    }

    // If a more recent probe explicitly returned auth_err or unreachable on a non-overage account, surface it
    if (
      latestAny &&
      latestAny.id !== latestOk.id &&
      (latestAny.status === "auth_err" || latestAny.status === "unreachable") &&
      probeAgeSec > defaults.max_probe_staleness_sec
    ) {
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
        probe_status: latestAny.status,
        eligible: false,
        disqualify_reason: `probe unhealthy (${latestAny.status}) and last ok snapshot is stale`,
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
        probe_status: latestOk.status,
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
        probe_status: latestOk.status,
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
      probe_status: latestOk.status,
      eligible: true,
    };
  });
}

export interface SelectAccountOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  worktreePath?: string;
  surface?: "shim" | "dispatch" | "mcp" | "explain";
  recordDecision?: boolean;
  nowMs?: number;
}

export function selectAccount(
  config: HungryConfig,
  store: StateStore,
  options: SelectAccountOptions = {},
): RoutingResult {
  const nowMs = options.nowMs ?? Date.now();
  const tier = options.tier ?? config.defaults.default_tier;
  const reqCli = options.cli;

  store.reapDeadLeases(nowMs);

  const stickyAccountId = options.worktreePath
    ? store.getLastAccountForWorktree(options.worktreePath, reqCli)
    : null;

  const candidates: CandidateEvaluation[] = [];

  for (const account of config.accounts) {
    if (!account.enabled) {
      continue;
    }
    if (reqCli && account.cli !== reqCli) {
      continue;
    }
    const modelSpec = account.models[tier];
    if (!modelSpec) {
      continue;
    }

    const activeLeases = store.getActiveLeases(account.id).length;
    const sticky = stickyAccountId === account.id;

    // Concurrency gate (used especially by local Mac Studio slot)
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
        sticky,
        eligible: false,
        disqualify_reason: `active leases (${activeLeases}) >= max_concurrency (${account.max_concurrency})`,
        score: -1,
        max_window_ratio: 1,
        windows,
      });
      continue;
    }

    // Windowless local/health-probed account (e.g. OpenCode + oMLX)
    if (account.windows.length === 0) {
      if (account.collector === "local-http") {
        const healthSnap = store.getLatestSnapshot(account.id, "__health__");
        if (!healthSnap || healthSnap.status !== "ok") {
          candidates.push({
            account_id: account.id,
            cli: account.cli,
            role: modelSpec.role,
            tier,
            model_spec: modelSpec,
            active_leases: activeLeases,
            max_concurrency: account.max_concurrency ?? null,
            sticky,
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
      const score = freeRatio + (sticky ? config.defaults.sticky_bonus : 0);
      candidates.push({
        account_id: account.id,
        cli: account.cli,
        role: modelSpec.role,
        tier,
        model_spec: modelSpec,
        active_leases: activeLeases,
        max_concurrency: account.max_concurrency ?? null,
        sticky,
        eligible: true,
        score,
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
        sticky,
        eligible: false,
        disqualify_reason: failedWin.disqualify_reason,
        score: -1,
        max_window_ratio: maxWindowRatio,
        windows,
      });
      continue;
    }

    // EDF Expiring-Headroom Velocity:
    // Usable headroom right now across all binding windows divided by hours until soonest window reset.
    const usableHeadroom = windows.reduce(
      (minH, w) => Math.min(minH, w.corridor_ceiling - w.effective_utilization),
      1.0,
    );
    const soonestResetHours = windows.reduce(
      (minT, w) => Math.min(minT, Math.max(MIN_REMAINING_HOURS, w.remaining_hours)),
      Number.POSITIVE_INFINITY,
    );

    const expiringVelocity = usableHeadroom / soonestResetHours;
    const stickyAdd =
      sticky && usableHeadroom >= MIN_STICKY_HEADROOM
        ? config.defaults.sticky_bonus
        : 0;

    candidates.push({
      account_id: account.id,
      cli: account.cli,
      role: modelSpec.role,
      tier,
      model_spec: modelSpec,
      active_leases: activeLeases,
      max_concurrency: account.max_concurrency ?? null,
      sticky,
      eligible: true,
      score: expiringVelocity + stickyAdd,
      max_window_ratio: maxWindowRatio,
      windows,
    });
  }

  // Sort eligible primary accounts first by score DESC, then eligible overflow accounts by score DESC
  const eligiblePrimary = candidates
    .filter((c) => c.eligible && c.role === "primary")
    .sort((a, b) => b.score - a.score);
  const eligibleOverflow = candidates
    .filter((c) => c.eligible && c.role === "overflow")
    .sort((a, b) => b.score - a.score);

  const chosen = eligiblePrimary[0] ?? eligibleOverflow[0] ?? null;
  const usedOverflow = eligiblePrimary.length === 0 && chosen !== null;

  const sortedAll = [
    ...eligiblePrimary,
    ...eligibleOverflow,
    ...candidates.filter((c) => !c.eligible),
  ];

  if (options.recordDecision !== false) {
    store.recordRoutingDecision({
      decided_at_ms: nowMs,
      surface: options.surface ?? "explain",
      req_cli: reqCli,
      req_tier: tier,
      chosen_account_id: chosen?.account_id ?? null,
      candidates: sortedAll.map((c) => ({
        account_id: c.account_id,
        cli: c.cli,
        role: c.role,
        eligible: c.eligible,
        score: Number(c.score.toFixed(5)),
        disqualify_reason: c.disqualify_reason,
      })),
    });
  }

  return {
    decided_at_ms: nowMs,
    requested_tier: tier,
    requested_cli: reqCli,
    chosen,
    used_overflow: usedOverflow,
    candidates: sortedAll,
  };
}
