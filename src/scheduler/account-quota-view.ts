import { isOverageSpendState } from "../overage/classify.js";
import type {
  AccountRateLimitState,
  AccountSpec,
  DefaultsConfig,
  StoredWindowQuote,
  WindowEvaluation,
  WindowSpec,
} from "../types.js";
import type { StoreEvaluationContext } from "./evaluation-context.js";
import { computeCorridorCeiling, computeWindowTiming } from "./window-math.js";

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

function formatDurationShort(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1).replace(/\.0$/, "")}h`;
  return `${(s / 86400).toFixed(1).replace(/\.0$/, "")}d`;
}

const percent = (fraction: number, digits = 1): string => `${(fraction * 100).toFixed(digits)}%`;

const PROBE_FAILURES: Partial<Record<StoredWindowQuote["status"], string>> = {
  auth_err: "auth error",
  rate_limited: "probe rate-limited",
  unreachable: "probe unreachable",
  parse_err: "probe parse error",
};

function probeFailureReason(account: AccountSpec, quote: StoredWindowQuote): string {
  const detail = quote.error_msg?.trim();
  const problem = PROBE_FAILURES[quote.status] ?? `probe failed (${quote.status})`;
  const reason = detail ? `${problem}: ${detail}` : problem;
  const needsHint = quote.status === "auth_err" && !/hungry-agents login/i.test(reason);
  return needsHint ? `${reason} — run "hungry-agents login ${account.id}"` : reason;
}

function missingQuoteReason(account: AccountSpec, spec: WindowSpec): string | null {
  if (account.collector !== "manual") return `no quota snapshot yet — run "hungry-agents probe"`;
  if (!account.included_only) return null;
  return (
    "no quota snapshot yet (included-only requires a recorded reading — run " +
    `"hungry-agents set-quota ${account.id} ${spec.id} <pct>")`
  );
}

function evaluateWindow(
  spec: WindowSpec,
  account: AccountSpec,
  defaults: DefaultsConfig,
  ctx: StoreEvaluationContext,
  nowMs: number,
  probeThrottled: boolean,
): WindowEvaluation {
  const quote = ctx.windowQuote(account.id, spec.id);
  // While probes are throttled, keep estimating from the last reading (or zero)
  // plus the turns recorded since, instead of failing closed.
  const estimating = probeThrottled && (!quote || quote.status === "rate_limited");
  const baseline = quote?.status === "ok" || estimating ? quote : null;
  const measured = baseline && (!estimating || baseline.utilization > 0 || baseline.resets_at_ms !== null);
  const probedAtMs = measured ? baseline.probed_at_ms : null;
  const ageFromMs = estimating ? probedAtMs : (quote?.probed_at_ms ?? null);
  const probeAgeSec = ageFromMs === null ? null : Math.max(0, (nowMs - ageFromMs) / 1000);

  const timing = computeWindowTiming(spec, nowMs, probedAtMs, baseline?.resets_at_ms ?? null);
  const ceiling = computeCorridorCeiling(spec, timing.elapsedFraction);
  const probed = timing.rolledOverSinceProbe ? 0 : (baseline?.utilization ?? 0);

  // Count recorded turns the reading does not include, from this period only.
  const periodStartMs =
    spec.kind === "calendar" ? timing.windowStartMs : Math.max(0, nowMs - spec.duration_hours * 3_600_000);
  let countFromMs = 0;
  if (measured && !timing.rolledOverSinceProbe) countFromMs = baseline.probed_at_ms;
  else if (measured) countFromMs = Math.max(baseline.probed_at_ms, timing.windowStartMs, periodStartMs);
  else if (estimating) countFromMs = periodStartMs;
  const optimisticDelta = ctx.optimisticDelta(account.id, spec.id, countFromMs);
  const used = probed + optimisticDelta;

  const rejection = (): string | null => {
    if (!baseline && !estimating) {
      if (quote) return probeFailureReason(account, quote);
      const missing = missingQuoteReason(account, spec);
      if (missing) return missing;
      return used >= ceiling ? `at ${percent(used)} >= ceiling ${percent(ceiling)}` : null;
    }
    const maxAgeSec = defaults.max_probe_staleness_sec;
    if (account.included_only && !probeThrottled && probeAgeSec !== null && probeAgeSec > maxAgeSec) {
      return (
        `stale probe (${formatDurationShort(probeAgeSec)} old; max ${formatDurationShort(maxAgeSec)} ` +
        `for included-only) — run "hungry-agents probe"`
      );
    }
    if (used >= spec.hard_limit) {
      return `window "${spec.id}" at ${percent(used)} >= hard limit ${percent(spec.hard_limit)}`;
    }
    if (used >= ceiling) {
      return (
        `window "${spec.id}" at ${percent(used)} >= pace corridor ${percent(ceiling)} ` +
        `(elapsed ${percent(timing.elapsedFraction, 0)})`
      );
    }
    return null;
  };
  const reason = rejection();
  return {
    window_id: spec.id,
    probed_utilization: probed,
    optimistic_delta: optimisticDelta,
    effective_utilization: used,
    corridor_ceiling: ceiling,
    hard_limit: spec.hard_limit,
    target: spec.target,
    resets_at_ms: timing.resetsAtMs,
    remaining_hours: timing.remainingHours,
    elapsed_fraction: timing.elapsedFraction,
    probe_age_sec: probeAgeSec,
    probe_status: estimating ? "rate_limited" : (quote?.status ?? "missing"),
    eligible: reason === null,
    ...(reason === null ? {} : { disqualify_reason: reason }),
  };
}

export function evaluateAccountQuota(
  account: AccountSpec,
  defaults: DefaultsConfig,
  ctx: StoreEvaluationContext,
  nowMs: number,
  filterWindowIds?: string[],
): AccountQuotaView {
  const specs = account.windows.filter((w) => !filterWindowIds || filterWindowIds.includes(w.id));
  const quotaFile = ctx.quotaFile(account.id);
  const rateLimit = quotaFile?.rate_limit ?? null;
  const probeThrottled =
    rateLimit !== null || specs.some((s) => ctx.windowQuote(account.id, s.id)?.status === "rate_limited");
  const windows = specs.map((spec) => evaluateWindow(spec, account, defaults, ctx, nowMs, probeThrottled));

  const untrustworthy = (w: WindowEvaluation): boolean => {
    if (w.probe_status === "rate_limited") return false;
    if (w.probe_status !== "ok") return true;
    return !probeThrottled && w.probe_age_sec !== null && w.probe_age_sec > defaults.max_probe_staleness_sec;
  };
  return {
    windows,
    inOverageSpendState: isOverageSpendState(windows),
    probeFailClosed: account.included_only && windows.some(untrustworthy),
    rateLimit,
    quotaExhaustedUntilMs: quotaFile?.quota_exhausted_until_ms ?? null,
  };
}
