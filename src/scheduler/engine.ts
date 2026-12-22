import { accountMaxOverageUsd } from "../overage/account.js";
import { loadOverageLedger } from "../overage/ledger.js";
import { FsStateStore } from "../state/fs-store.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";
import {
  anyAccountTagged,
  evaluateAccountScope,
  formatScopeWarning,
} from "../project/scope.js";
import { resolveProjectScope } from "../project/resolve.js";
import {
  AccountSpec,
  CandidateEvaluation,
  CapabilityTier,
  DefaultsConfig,
  HarnessId,
  HungryConfig,
  ModelTierSpec,
  RoutingProjectScope,
  RoutingResult,
  WindowEvaluation,
} from "../types.js";

export type { ComputedTiming } from "./window-math.js";
export { computeCorridorCeiling, computeWindowTiming } from "./window-math.js";

const MIN_REMAINING_HOURS = 0.25;
const MIN_CACHE_STICKY_HEADROOM = 0.03;
const FULL_WARM_CACHE_TOKENS = 80_000;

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
  ctx?: StoreEvaluationContext,
): WindowEvaluation[] {
  const evaluationCtx = ctx ?? new StoreEvaluationContext(store);
  return evaluateAccountQuota(
    account,
    defaults,
    evaluationCtx,
    nowMs,
    filterWindowIds,
  ).windows;
}

function maxWindowRatio(windows: WindowEvaluation[]): number {
  return windows.reduce(
    (acc, w) => Math.max(acc, w.effective_utilization / w.hard_limit),
    0,
  );
}

interface CandidateVerdict {
  activeLeases: number;
  warmCacheTokens: number;
  cacheStickinessBonus: number;
  eligible: boolean;
  disqualifyReason?: string;
  score: number;
  maxWindowRatio: number;
  windows: WindowEvaluation[];
}

function buildCandidate(
  account: AccountSpec,
  modelSpec: ModelTierSpec,
  tier: CapabilityTier,
  verdict: CandidateVerdict,
): CandidateEvaluation {
  const candidate: CandidateEvaluation = {
    account_id: account.id,
    cli: account.cli,
    role: modelSpec.role,
    tier,
    model_spec: modelSpec,
    active_leases: verdict.activeLeases,
    max_concurrency: account.max_concurrency ?? null,
    warm_cache_tokens: verdict.warmCacheTokens,
    cache_stickiness_bonus: verdict.cacheStickinessBonus,
    eligible: verdict.eligible,
    score: verdict.score,
    max_window_ratio: verdict.maxWindowRatio,
    windows: verdict.windows,
  };
  if (verdict.disqualifyReason !== undefined) {
    candidate.disqualify_reason = verdict.disqualifyReason;
  }
  return candidate;
}

export interface SelectAccountOptions {
  tier?: CapabilityTier;
  cli?: HarnessId;
  worktreePath?: string;
  nowMs?: number;
  /** When set, only consider this account (e.g. resume-session on the profile that owns the harness id). */
  preferredAccountId?: string;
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
  const evalCtx = new StoreEvaluationContext(store);

  const scopeCwd = options.worktreePath ?? ".";
  const projectScope = resolveProjectScope(scopeCwd, config);
  const taggedAccountsExist = anyAccountTagged(config.accounts);
  const scopeWarning = formatScopeWarning(
    projectScope,
    config.defaults,
    taggedAccountsExist,
  );
  const routingProjectScope: RoutingProjectScope = {
    is_git_repo: projectScope.is_git_repo,
    origin_id: projectScope.origin_id,
    origin_url: projectScope.origin_url,
    tags: projectScope.tags,
    tag_sources: projectScope.tag_sources,
    path_fallback: projectScope.path_fallback,
  };

  const warmCache = options.worktreePath
    ? store.getWarmCacheContextForWorktree({
        worktreePath: options.worktreePath,
        nowMs,
        cacheTtlMs,
        cli: reqCli,
      })
    : null;

  const candidates: CandidateEvaluation[] = [];

  const preferredAccountId = options.preferredAccountId?.trim();
  for (const account of config.accounts) {
    if (!account.enabled) continue;
    if (preferredAccountId && account.id !== preferredAccountId) continue;
    if (reqCli && account.cli !== reqCli) continue;

    const modelSpec = account.models[tier];
    if (!modelSpec) continue;

    const activeLeases = store.getActiveLeases(account.id).length;

    const scopeGate = evaluateAccountScope(
      account,
      projectScope,
      config.defaults,
      taggedAccountsExist,
    );
    if (!scopeGate.eligible) {
      candidates.push(
        buildCandidate(account, modelSpec, tier, {
          activeLeases,
          warmCacheTokens: 0,
          cacheStickinessBonus: 0,
          eligible: false,
          disqualifyReason: scopeGate.reason ?? "project scope",
          score: -1,
          maxWindowRatio: 1,
          windows: [],
        }),
      );
      continue;
    }

    const warmContext =
      warmCache && warmCache.accountId === account.id ? warmCache : null;
    const warmTokens = warmContext ? warmContext.cachedTokens : 0;
    const rawCacheBonus = warmContext
      ? computeCacheStickinessBonus({
          cachedTokens: warmTokens,
          idleMs: warmContext.idleMs,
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
        evalCtx,
      );
      candidates.push(
        buildCandidate(account, modelSpec, tier, {
          activeLeases,
          warmCacheTokens: warmTokens,
          cacheStickinessBonus: 0,
          eligible: false,
          disqualifyReason: `active leases (${activeLeases}) >= max_concurrency (${account.max_concurrency})`,
          score: -1,
          maxWindowRatio: 1,
          windows,
        }),
      );
      continue;
    }

    if (account.windows.length === 0) {
      if (account.collector === "local-http") {
        const healthSnap = store.getWindowQuote(account.id, "__health__");
        if (!healthSnap || healthSnap.status !== "ok") {
          candidates.push(
            buildCandidate(account, modelSpec, tier, {
              activeLeases,
              warmCacheTokens: warmTokens,
              cacheStickinessBonus: 0,
              eligible: false,
              disqualifyReason: healthSnap
                ? `local server unhealthy (${healthSnap.status}: ${healthSnap.error_msg ?? "unreachable"})`
                : `local server unprobed (run "hungry-agents probe")`,
              score: -1,
              maxWindowRatio: 0,
              windows: [],
            }),
          );
          continue;
        }
      }

      const freeRatio = account.max_concurrency
        ? (account.max_concurrency - activeLeases) / account.max_concurrency
        : 1.0;
      candidates.push(
        buildCandidate(account, modelSpec, tier, {
          activeLeases,
          warmCacheTokens: warmTokens,
          cacheStickinessBonus: rawCacheBonus,
          eligible: true,
          score: freeRatio + rawCacheBonus,
          maxWindowRatio: 0,
          windows: [],
        }),
      );
      continue;
    }

    const windows = evaluateAccountWindows(
      account,
      config.defaults,
      store,
      nowMs,
      modelSpec.windows,
      evalCtx,
    );
    const failedWin = windows.find((w) => !w.eligible);

    if (failedWin) {
      candidates.push(
        buildCandidate(account, modelSpec, tier, {
          activeLeases,
          warmCacheTokens: warmTokens,
          cacheStickinessBonus: 0,
          eligible: false,
          disqualifyReason: failedWin.disqualify_reason,
          score: -1,
          maxWindowRatio: maxWindowRatio(windows),
          windows,
        }),
      );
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

    candidates.push(
      buildCandidate(account, modelSpec, tier, {
        activeLeases,
        warmCacheTokens: warmTokens,
        cacheStickinessBonus: appliedCacheBonus,
        eligible: true,
        score: expiringVelocity + appliedCacheBonus,
        maxWindowRatio: maxWindowRatio(windows),
        windows,
      }),
    );
  }

  const eligiblePrimary = candidates
    .filter((c) => c.eligible && c.role === "primary")
    .sort((a, b) => b.score - a.score);
  const eligibleOverflow = candidates
    .filter((c) => c.eligible && c.role === "overflow")
    .sort((a, b) => b.score - a.score);

  let chosen = eligiblePrimary[0] ?? eligibleOverflow[0] ?? null;
  const usedOverflow = eligiblePrimary.length === 0 && chosen !== null;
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

      const scopeGate = evaluateAccountScope(
        account,
        projectScope,
        config.defaults,
        taggedAccountsExist,
      );
      if (!scopeGate.eligible) continue;

      const activeLeases = store.getActiveLeases(account.id).length;
      if (
        account.max_concurrency !== undefined &&
        activeLeases >= account.max_concurrency
      ) {
        continue;
      }

      const ledger = loadOverageLedger(store.paths, account.id, nowMs);
      if (ledger.attributed_usd >= cap) continue;

      const quotaView = evaluateAccountQuota(
        account,
        config.defaults,
        evalCtx,
        nowMs,
        modelSpec.windows,
      );
      if (quotaView.probeFailClosed) continue;
      if (!quotaView.inOverageSpendState) continue;

      const headroomUsd = cap - ledger.attributed_usd;
      const candidate = buildCandidate(account, modelSpec, tier, {
        activeLeases,
        warmCacheTokens: 0,
        cacheStickinessBonus: 0,
        eligible: true,
        score: headroomUsd,
        maxWindowRatio: maxWindowRatio(quotaView.windows),
        windows: quotaView.windows,
      });
      candidate.overage_attributed_usd = ledger.attributed_usd;
      candidate.overage_cap_usd = cap;
      candidate.paid_overage_fallback = true;
      overageCandidates.push(candidate);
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
    project_scope: routingProjectScope,
    scope_warning: scopeWarning,
  };
}