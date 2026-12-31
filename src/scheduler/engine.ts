import { cachedModelRefusal, refreshModelRefusal } from "../collectors/claude-model-access.js";
import { withCurrentModel } from "../config/models.js";
import { accountMaxOverageUsd } from "../overage/account.js";
import { loadOverageLedger } from "../overage/ledger.js";
import type { HungryPaths } from "../paths.js";
import { resolveProjectScope } from "../project/resolve.js";
import { anyAccountTagged, formatScopeWarning, scopeConflict } from "../project/scope.js";
import type { FsStateStore } from "../state/fs-store.js";
import { CAPABILITY_TIERS } from "../types.js";
import type {
  AccountSpec,
  CandidateEvaluation,
  CapabilityTier,
  DefaultsConfig,
  HarnessId,
  HungryConfig,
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

interface RoutingOptions {
  tier?: CapabilityTier;
  cli?: HarnessId | undefined;
  worktreePath?: string;
  nowMs?: number;
  keepModel?: HarnessId | true | undefined;
}

type ModelChoice = Pick<CandidateEvaluation, "model_tier" | "model_spec">;

function modelChoices(account: AccountSpec, tier: CapabilityTier, paths: HungryPaths): ModelChoice[] {
  return CAPABILITY_TIERS.slice(CAPABILITY_TIERS.indexOf(tier)).flatMap((t) => {
    const spec = account.models[t];
    if (!spec) return [];
    const model_spec = withCurrentModel(account, spec, paths);
    if (t === tier) return [{ model_spec }];
    return model_spec.model ? [{ model_spec, model_tier: t }] : [];
  });
}

/** A pinned account skips quota ranking, but uses the same tier ladder. */
export async function selectForcedModel(
  account: AccountSpec,
  tier: CapabilityTier,
  paths: HungryPaths,
  keepModel: boolean,
): Promise<ModelChoice | undefined> {
  for (const choice of modelChoices(account, tier, paths)) {
    if (keepModel || !(await refreshModelRefusal(account, choice.model_spec.model, paths))) return choice;
  }
  return undefined;
}

const modelKey = (accountId: string, model: string | undefined): string => JSON.stringify([accountId, model]);

function keepsModel(account: AccountSpec, options: RoutingOptions): boolean {
  return options.keepModel === true || options.keepModel === account.cli;
}

function canTryModel(
  account: AccountSpec,
  model: ModelChoice,
  paths: HungryPaths,
  refused: ReadonlySet<string>,
): boolean {
  return !refused.has(modelKey(account.id, model.model_spec.model)) &&
    !cachedModelRefusal(account, model.model_spec.model, paths);
}

export function selectAccount(
  config: HungryConfig,
  store: FsStateStore,
  options: RoutingOptions = {},
  refused: ReadonlySet<string> = new Set(),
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
    model: ModelChoice,
    found: Partial<CandidateEvaluation>,
  ): CandidateEvaluation => ({
    account_id: account.id,
    cli: account.cli,
    role: model.model_spec.role,
    tier,
    ...model,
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

  const evaluate = (account: AccountSpec, model: ModelChoice): CandidateEvaluation => {
    const { model_spec: modelSpec } = model;
    const conflict = scopeConflict(account, scope, defaults, taggedAccountsExist);
    if (conflict) return candidate(account, model, { disqualify_reason: conflict });

    const activeLeases = ctx.activeLeaseCount(account.id);
    const limit = account.max_concurrency;
    const windows =
      account.windows.length > 0
        ? evaluateAccountQuota(account, defaults, ctx, nowMs, modelSpec.windows).windows
        : [];
    const warm = warmCache?.accountId === account.id ? warmCache : null;
    const measured = { windows, warm_cache_tokens: warm?.cachedTokens ?? 0 };
    if (limit !== undefined && activeLeases >= limit) {
      return candidate(account, model, {
        ...measured,
        disqualify_reason: `active leases (${activeLeases}) >= max_concurrency (${limit})`,
      });
    }
    const bonus = warm ? cacheStickinessBonus(warm, cacheTtlMs, defaults.max_cache_stickiness_bonus) : 0;

    if (account.windows.length === 0) {
      const health = store.getWindowQuote(account.id, "__health__");
      if (account.collector === "local-http" && health?.status !== "ok") {
        return candidate(account, model, {
          ...measured,
          max_window_ratio: 0,
          disqualify_reason: health
            ? `local server unhealthy (${health.status}: ${health.error_msg ?? "unreachable"})`
            : `local server unprobed (run "hungry-agents probe")`,
        });
      }
      const freeRatio = limit ? (limit - activeLeases) / limit : 1.0;
      return candidate(account, model, {
        ...measured,
        cache_stickiness_bonus: bonus,
        eligible: true,
        score: freeRatio + bonus,
        max_window_ratio: 0,
      });
    }

    const metered = { ...measured, max_window_ratio: maxWindowRatio(windows) };
    const failed = windows.find((w) => !w.eligible);
    if (failed) return candidate(account, model, { ...metered, disqualify_reason: failed.disqualify_reason });

    // Quota that is about to reset is worth spending first.
    const headroom = Math.min(1.0, ...windows.map((w) => w.corridor_ceiling - w.effective_utilization));
    const hoursLeft = Math.min(...windows.map((w) => Math.max(MIN_REMAINING_HOURS, w.remaining_hours)));
    const appliedBonus = headroom >= MIN_CACHE_STICKY_HEADROOM ? bonus : 0;
    return candidate(account, model, {
      ...metered,
      cache_stickiness_bonus: appliedBonus,
      eligible: true,
      score: headroom / hoursLeft + appliedBonus,
    });
  };

  /** Last resort: an account at its included limit whose owner set a paid budget with room left. */
  const evaluatePaid = (account: AccountSpec, model: ModelChoice): CandidateEvaluation | null => {
    const { model_spec: modelSpec } = model;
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
    return candidate(account, model, {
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
    if (!account.enabled || (options.cli && account.cli !== options.cli) || !account.models[tier]) return [];
    const choices = modelChoices(account, tier, store.paths);
    const requested = choices[0]!;
    const model = keepsModel(account, options) ? requested : choices.find((c) => canTryModel(account, c, store.paths, refused));
    return [{ account, requested, model }];
  });
  /** An account whose files nobody can read must not keep the others from being used. */
  const orElse = <T>(judge: () => T, unreadable: (why: string) => T): T => {
    try {
      return judge();
    } catch (err) {
      return unreadable(err instanceof Error ? err.message : String(err));
    }
  };
  const byTierAndScore = (a: CandidateEvaluation, b: CandidateEvaluation) =>
    tierRank(a) - tierRank(b) || b.score - a.score;
  const evaluated = considered.map(({ account, requested, model }) => {
    if (!model) {
      return candidate(account, requested, {
        model_refused: true,
        disqualify_reason: `needs usage credits for ${requested.model_spec.model} and has no usable lower tier`,
      });
    }
    return orElse(
      () => evaluate(account, model),
      (why) => candidate(account, model, { disqualify_reason: `its quota could not be read (${why})` }),
    );
  });
  const included = evaluated.filter((c) => c.eligible).sort((a, b) =>
    tierRank(a) - tierRank(b) || Number(a.role === "overflow") - Number(b.role === "overflow") || b.score - a.score,
  );
  const paid =
    included.length > 0
      ? []
      : considered
          .map(({ account, model }) => model && orElse(() => evaluatePaid(account, model), () => null))
          .filter((c) => c != null)
          .sort(byTierAndScore);
  const usable = [...included, ...paid];
  const chosen = usable[0] ?? null;

  return {
    decided_at_ms: nowMs,
    requested_tier: tier,
    requested_cli: options.cli,
    chosen,
    used_overflow: included[0]?.role === "overflow",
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

export const tierRank = (candidate: CandidateEvaluation): number =>
  CAPABILITY_TIERS.indexOf(candidate.model_tier ?? candidate.tier);

/** Refreshes access for accounts with quota. A refusal can expose a lower model and its own quota windows. */
export async function selectAccountWithAccess(
  config: HungryConfig,
  store: FsStateStore,
  options: RoutingOptions,
): Promise<RoutingResult> {
  const refused = new Set<string>();
  const accounts = new Map(config.accounts.map((a) => [a.id, a]));
  for (;;) {
    const routing = selectAccount(config, store, options, refused);
    const checked = await Promise.all(routing.candidates.filter((c) => c.eligible).map(async (c) => {
      const account = accounts.get(c.account_id)!;
      const model = c.model_spec.model;
      return !keepsModel(account, options) && await refreshModelRefusal(account, model, store.paths)
        ? modelKey(account.id, model)
        : null;
    }));
    const blocked = checked.filter((key) => key !== null);
    if (blocked.length === 0) return routing;
    for (const key of blocked) refused.add(key);
  }
}
