import { withCurrentModel } from "../config/models.js";
import { accountMaxOverageUsd } from "../overage/account.js";
import { loadOverageLedger } from "../overage/ledger.js";
import { resolveProjectScope } from "../project/resolve.js";
import { anyAccountTagged, formatScopeWarning, scopeConflict } from "../project/scope.js";
import type { FsStateStore } from "../state/fs-store.js";
import type {
  AccountSpec,
  CandidateEvaluation,
  CapabilityTier,
  DefaultsConfig,
  HarnessId,
  HungryConfig,
  ModelTierSpec,
  RoutingResult,
  WindowEvaluation,
} from "../types.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";

const MIN_REMAINING_HOURS = 0.25;
const MIN_CACHE_STICKY_HEADROOM = 0.03;
const FULL_WARM_CACHE_TOKENS = 80_000;

/**
 * How much to favour the account whose prompt cache is still warm here: more
 * for more cached tokens and a fresher cache, nothing once the cache expired.
 */
function cacheStickinessBonus(
  warm: { cachedTokens: number; idleMs: number },
  cacheTtlMs: number,
  maxBonus: number,
): number {
  if (cacheTtlMs <= 0 || warm.idleMs > cacheTtlMs) return 0;
  const tokenFactor = Math.min(1.0, warm.cachedTokens / FULL_WARM_CACHE_TOKENS);
  const freshnessFactor = 1.0 - 0.5 * (warm.idleMs / cacheTtlMs);
  return maxBonus * tokenFactor * freshnessFactor;
}

export function evaluateAccountWindows(
  account: AccountSpec,
  defaults: DefaultsConfig,
  store: FsStateStore,
  nowMs: number,
  filterWindowIds?: string[],
): WindowEvaluation[] {
  return evaluateAccountQuota(account, defaults, new StoreEvaluationContext(store), nowMs, filterWindowIds).windows;
}

function maxWindowRatio(windows: WindowEvaluation[]): number {
  return Math.max(0, ...windows.map((w) => w.effective_utilization / w.hard_limit));
}

export function selectAccount(
  config: HungryConfig,
  store: FsStateStore,
  options: { tier?: CapabilityTier; cli?: HarnessId | undefined; worktreePath?: string; nowMs?: number } = {},
): RoutingResult {
  const nowMs = options.nowMs ?? Date.now();
  const { defaults } = config;
  const tier = options.tier ?? defaults.default_tier;
  const cacheTtlMs = defaults.cache_ttl_sec * 1000;

  store.reapDeadLeases(nowMs);
  const ctx = new StoreEvaluationContext(store);
  const scope = resolveProjectScope(options.worktreePath ?? ".", config);
  const taggedAccountsExist = anyAccountTagged(config.accounts);
  const warmCache = options.worktreePath
    ? store.getWarmCacheContextForWorktree({
        worktreePath: options.worktreePath,
        nowMs,
        cacheTtlMs,
        cli: options.cli,
      })
    : null;

  /** The candidate as rejected; the caller overrides what it finds out. */
  const candidate = (
    account: AccountSpec,
    modelSpec: ModelTierSpec,
    found: Partial<CandidateEvaluation>,
  ): CandidateEvaluation => ({
    account_id: account.id,
    cli: account.cli,
    role: modelSpec.role,
    tier,
    model_spec: withCurrentModel(account, modelSpec, store.paths),
    active_leases: ctx.activeLeaseCount(account.id),
    max_concurrency: account.max_concurrency ?? null,
    warm_cache_tokens: 0,
    cache_stickiness_bonus: 0,
    eligible: false,
    score: -1,
    max_window_ratio: 1,
    windows: [],
    ...found,
  });

  const evaluate = (account: AccountSpec, modelSpec: ModelTierSpec): CandidateEvaluation => {
    const conflict = scopeConflict(account, scope, defaults, taggedAccountsExist);
    if (conflict) return candidate(account, modelSpec, { disqualify_reason: conflict });

    const activeLeases = ctx.activeLeaseCount(account.id);
    const limit = account.max_concurrency;
    const windows =
      account.windows.length > 0
        ? evaluateAccountQuota(account, defaults, ctx, nowMs, modelSpec.windows).windows
        : [];
    const warm = warmCache?.accountId === account.id ? warmCache : null;
    const measured = { windows, warm_cache_tokens: warm?.cachedTokens ?? 0 };
    if (limit !== undefined && activeLeases >= limit) {
      return candidate(account, modelSpec, {
        ...measured,
        disqualify_reason: `active leases (${activeLeases}) >= max_concurrency (${limit})`,
      });
    }
    const bonus = warm ? cacheStickinessBonus(warm, cacheTtlMs, defaults.max_cache_stickiness_bonus) : 0;

    if (account.windows.length === 0) {
      const health = store.getWindowQuote(account.id, "__health__");
      if (account.collector === "local-http" && health?.status !== "ok") {
        return candidate(account, modelSpec, {
          ...measured,
          max_window_ratio: 0,
          disqualify_reason: health
            ? `local server unhealthy (${health.status}: ${health.error_msg ?? "unreachable"})`
            : `local server unprobed (run "hungry-agents probe")`,
        });
      }
      const freeRatio = limit ? (limit - activeLeases) / limit : 1.0;
      return candidate(account, modelSpec, {
        ...measured,
        cache_stickiness_bonus: bonus,
        eligible: true,
        score: freeRatio + bonus,
        max_window_ratio: 0,
      });
    }

    const metered = { ...measured, max_window_ratio: maxWindowRatio(windows) };
    const failed = windows.find((w) => !w.eligible);
    if (failed) return candidate(account, modelSpec, { ...metered, disqualify_reason: failed.disqualify_reason });

    // Quota that is about to reset is worth spending first.
    const headroom = Math.min(1.0, ...windows.map((w) => w.corridor_ceiling - w.effective_utilization));
    const hoursLeft = Math.min(...windows.map((w) => Math.max(MIN_REMAINING_HOURS, w.remaining_hours)));
    const appliedBonus = headroom >= MIN_CACHE_STICKY_HEADROOM ? bonus : 0;
    return candidate(account, modelSpec, {
      ...metered,
      cache_stickiness_bonus: appliedBonus,
      eligible: true,
      score: headroom / hoursLeft + appliedBonus,
    });
  };

  /** Last resort: an account at its included limit whose owner set a paid budget with room left. */
  const evaluatePaid = (account: AccountSpec, modelSpec: ModelTierSpec): CandidateEvaluation | null => {
    const cap = accountMaxOverageUsd(account);
    if (cap === null || scopeConflict(account, scope, defaults, taggedAccountsExist)) return null;
    const activeLeases = ctx.activeLeaseCount(account.id);
    if (account.max_concurrency !== undefined && activeLeases >= account.max_concurrency) return null;
    const spent = loadOverageLedger(store.paths, account.id, nowMs).attributed_usd;
    if (spent >= cap) return null;
    const quota = evaluateAccountQuota(account, defaults, ctx, nowMs, modelSpec.windows);
    if (quota.probeFailClosed || !quota.inOverageSpendState || (quota.quotaExhaustedUntilMs ?? 0) > nowMs) {
      return null;
    }
    return candidate(account, modelSpec, {
      eligible: true,
      score: cap - spent,
      max_window_ratio: maxWindowRatio(quota.windows),
      windows: quota.windows,
      overage_attributed_usd: spent,
      overage_cap_usd: cap,
      paid_overage_fallback: true,
    });
  };

  const considered = config.accounts.flatMap((account) => {
    const modelSpec = account.models[tier];
    const wanted = account.enabled && (!options.cli || account.cli === options.cli);
    return wanted && modelSpec ? [{ account, modelSpec }] : [];
  });
  /** An account whose files nobody can read must not keep the others from being used. */
  const orElse = <T>(judge: () => T, unreadable: (why: string) => T): T => {
    try {
      return judge();
    } catch (err) {
      return unreadable(err instanceof Error ? err.message : String(err));
    }
  };
  const byScore = (a: CandidateEvaluation, b: CandidateEvaluation) => b.score - a.score;
  const evaluated = considered.map(({ account, modelSpec }) =>
    orElse(
      () => evaluate(account, modelSpec),
      (why) => candidate(account, modelSpec, { disqualify_reason: `its quota could not be read (${why})` }),
    ),
  );
  const withRole = (role: string) => evaluated.filter((c) => c.eligible && c.role === role).sort(byScore);
  const primary = withRole("primary");
  const included = [...primary, ...withRole("overflow")];
  const paid =
    included.length > 0
      ? []
      : considered
          .map((c) => orElse(() => evaluatePaid(c.account, c.modelSpec), () => null))
          .filter((c) => c !== null)
          .sort(byScore);
  const usable = [...included, ...paid];
  const chosen = usable[0] ?? null;

  return {
    decided_at_ms: nowMs,
    requested_tier: tier,
    requested_cli: options.cli,
    chosen,
    used_overflow: primary.length === 0 && included.length > 0,
    used_paid_overage_fallback: paid.length > 0,
    candidates: [...usable, ...evaluated.filter((c) => !usable.some((u) => u.account_id === c.account_id))],
    project_scope: {
      is_git_repo: scope.is_git_repo,
      origin_id: scope.origin_id,
      origin_url: scope.origin_url,
      tags: scope.tags,
      tag_sources: scope.tag_sources,
      path_fallback: scope.path_fallback,
    },
    scope_warning: formatScopeWarning(scope, defaults, taggedAccountsExist),
  };
}
