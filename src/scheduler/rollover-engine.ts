import { accountMaxOverageUsd } from "../overage/account.js";
import { attributeOverageTurn } from "../overage/attribution.js";
import { loadOverageLedger } from "../overage/ledger.js";
import type { HungryPaths } from "../paths.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { HungryConfig, LeaseState } from "../types.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";
import {
  buildPostHookNotice,
  computeOverageDollarThresholds,
  computeWindowThresholds,
  decidePreToolUseVerdict,
  resolveLeaseStateTransition,
} from "./rollover-policy.js";
import type { HookVerdict, NormalizedHookInput } from "./rollover-types.js";
import { detectHarnessQuotaExhaustion } from "./quota-signal.js";

/** Set by the smoke matrix to have a child's lease treated as draining. */
export const SMOKE_DRAIN_ENV = "HUNGRY_AGENTS_SMOKE_DRAIN";

/** Records what a hook event says about quota use, and decides whether the session goes on. */
export function evaluateHookEvent(
  config: HungryConfig,
  store: FsStateStore,
  input: NormalizedHookInput,
  paths: HungryPaths,
  nowMs: number = Date.now(),
): HookVerdict {
  const unmanaged = (leaseState: LeaseState, graceRemaining: number): HookVerdict => ({
    allow: true,
    leaseState,
    graceRemaining,
    maxUtilization: 0,
  });
  if (!input.leaseId) return unmanaged("ACTIVE", config.defaults.wrap_up_grace_calls);
  let lease = store.getLease(input.leaseId);
  if (!lease || lease.state === "EXITED") return unmanaged(lease?.state ?? "ACTIVE", 0);
  const account = config.accounts.find((a) => a.id === lease!.account_id);
  if (!account) return unmanaged(lease.state, lease.grace_remaining);

  const leaseId = lease.lease_id;
  const modelSpec = account.models[lease.tier];
  const windowIds = modelSpec?.windows ?? account.windows.map((w) => w.id);
  const handoffTarget = store.handoffFilePath(leaseId);
  const turnEnded = input.event === "Stop" || input.event === "StopFailure";
  const evaluateQuota = () =>
    evaluateAccountQuota(account, config.defaults, new StoreEvaluationContext(store), nowMs, modelSpec?.windows);

  const setLeaseState = (state: LeaseState, graceRemaining: number): void => {
    store.updateLease(leaseId, (l) => {
      l.state = state;
      l.grace_remaining = graceRemaining;
      l.heartbeat_at_ms = nowMs;
      if (turnEnded) l.turn_ended_at_ms = nowMs;
      else delete l.turn_ended_at_ms;
    });
  };

  const exhausted = detectHarnessQuotaExhaustion({ account, activeWindowIds: windowIds, input, nowMs });
  if (exhausted) {
    if (exhausted.windowIds.length > 0) {
      store.recordHarnessQuotaExhaustion({
        account_id: account.id,
        window_ids: exhausted.windowIds,
        resets_at_ms: exhausted.resetsAtMs,
        fallback_hold_ms: exhausted.fallbackHoldMs,
        error_msg: exhausted.summary,
        now_ms: nowMs,
      });
    }
    setLeaseState("ROLLING_OVER", 0);
    return {
      allow: false,
      leaseState: "ROLLING_OVER",
      graceRemaining: 0,
      maxUtilization: 1,
      systemNotice: buildPostHookNotice({
        accountId: account.id,
        handoffTarget,
        transition: { nextState: "ROLLING_OVER", graceRemaining: 0 },
        summary: exhausted.summary,
      }),
    };
  }

  if ((input.event === "PostToolUse" || input.event === "Stop") && modelSpec) {
    attributeOverageTurn({
      paths,
      store,
      account,
      lease,
      quotaView: evaluateQuota(),
      transcriptPath: input.transcriptPath,
      nowMs,
    });
    lease =
      store.recordOptimisticTurnOnLease({
        lease_id: leaseId,
        window_ids: windowIds,
        delta_utilization: modelSpec.optimistic_turn_cost * 0.5,
        est_tokens: input.event === "Stop" ? 8000 : 4000,
        now_ms: nowMs,
      }) ?? lease;
  }

  const quota = evaluateQuota();
  const budgetUsd = accountMaxOverageUsd(account);
  const thresholds =
    budgetUsd !== null && quota.inOverageSpendState
      ? computeOverageDollarThresholds(loadOverageLedger(paths, account.id, nowMs).attributed_usd, budgetUsd)
      : computeWindowThresholds(quota.windows, config.defaults);
  // Lets the live smoke matrix test handoff without spending a real quota.
  const forceDrain = process.env[SMOKE_DRAIN_ENV] === "1" && lease.state === "ACTIVE";
  const state = forceDrain ? "DRAINING" : lease.state;
  const transition = resolveLeaseStateTransition(state, lease.grace_remaining, thresholds);

  const verdict: HookVerdict =
    input.event === "PreToolUse"
      ? decidePreToolUseVerdict({
          accountId: account.id,
          handoffTarget,
          allowGitNoVerify: config.defaults.allow_git_commit_no_verify,
          input,
          transition,
          thresholds,
        })
      : {
          allow: transition.nextState !== "ROLLING_OVER",
          leaseState: transition.nextState,
          graceRemaining: transition.graceRemaining,
          maxUtilization: thresholds.maxUtil,
          systemNotice: buildPostHookNotice({
            accountId: account.id,
            handoffTarget,
            transition,
            summary: thresholds.summary,
          }),
        };
  setLeaseState(verdict.leaseState, verdict.graceRemaining);
  return verdict;
}
