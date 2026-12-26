import { SMOKE_DRAIN_ENV } from "../hooks/canary.js";
import { accountMaxOverageUsd } from "../overage/account.js";
import {
  attributeOverageTurn,
  loadAttributedOverageUsd,
} from "../overage/attribution.js";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";
import {
  buildPostHookNotice,
  computeOverageDollarThresholds,
  computeWindowThresholds,
  decidePreToolUseVerdict,
  resolveLeaseStateTransition,
} from "./fuse-policy.js";
import { HookVerdict, NormalizedHookInput } from "./fuse-types.js";
import { detectHarnessQuotaExhaustion } from "./quota-signal.js";
import { HungryConfig, LeaseRecord, LeaseState } from "../types.js";

export function evaluateHookEvent(
  config: HungryConfig,
  store: FsStateStore,
  input: NormalizedHookInput,
  paths: HungryPaths,
  nowMs: number = Date.now(),
): HookVerdict {
  if (!input.leaseId) {
    return {
      allow: true,
      leaseState: "ACTIVE",
      graceRemaining: config.defaults.wrap_up_grace_calls,
      maxUtilization: 0,
    };
  }

  const foundLease = store.getLease(input.leaseId);
  if (!foundLease || foundLease.state === "EXITED") {
    return {
      allow: true,
      leaseState: foundLease?.state ?? "ACTIVE",
      graceRemaining: 0,
      maxUtilization: 0,
    };
  }

  let lease: LeaseRecord = foundLease;
  const account = config.accounts.find((a) => a.id === lease.account_id);
  if (!account) {
    return {
      allow: true,
      leaseState: lease.state,
      graceRemaining: lease.grace_remaining,
      maxUtilization: 0,
    };
  }

  const modelSpec = account.models[lease.tier];
  const activeWinIds =
    modelSpec?.windows ?? account.windows.map((w) => w.id);
  const handoffTarget = store.handoffFilePath(lease.lease_id);
  const overageCapUsd = accountMaxOverageUsd(account);
  let evalCtx = new StoreEvaluationContext(store);
  const windowFilter = modelSpec?.windows;

  const setLeaseState = (
    state: LeaseState,
    graceRemaining: number | null = null,
  ): void => {
    store.updateLease(lease.lease_id, (l) => {
      l.state = state;
      if (graceRemaining !== null) {
        l.grace_remaining = graceRemaining;
      }
      l.heartbeat_at_ms = nowMs;
      if (input.event === "Stop" || input.event === "StopFailure") {
        l.turn_ended_at_ms = nowMs;
      } else {
        delete l.turn_ended_at_ms;
      }
    });
  };

  if (input.event === "StopFailure" || input.event === "Stop") {
    const quotaFailure = detectHarnessQuotaExhaustion({
      account,
      activeWindowIds: activeWinIds,
      input,
      nowMs,
    });
    if (quotaFailure) {
      if (quotaFailure.windowIds.length > 0) {
        store.recordHarnessQuotaExhaustion({
          account_id: account.id,
          window_ids: quotaFailure.windowIds,
          resets_at_ms: quotaFailure.resetsAtMs,
          fallback_hold_ms: quotaFailure.fallbackHoldMs,
          error_msg: quotaFailure.summary,
          now_ms: nowMs,
        });
        evalCtx = new StoreEvaluationContext(store);
      }
      setLeaseState("FUSED", 0);
      return {
        allow: false,
        leaseState: "FUSED",
        graceRemaining: 0,
        maxUtilization: 1,
        systemNotice: buildPostHookNotice({
          accountId: account.id,
          handoffTarget,
          nextState: "FUSED",
          graceRemaining: 0,
          thresholds: {
            maxUtil: 1,
            triggeredHardAbort: true,
            triggeredFuse: true,
            triggeredWarn: true,
            summary: quotaFailure.summary,
          },
        }),
      };
    }
  }

  if (
    (input.event === "PostToolUse" || input.event === "Stop") &&
    modelSpec
  ) {
    attributeOverageTurn({
      paths,
      store,
      account,
      lease,
      quotaView: evaluateAccountQuota(
        account,
        config.defaults,
        evalCtx,
        nowMs,
        windowFilter,
      ),
      transcriptPath: input.transcriptPath,
      nowMs,
    });
    evalCtx.invalidateLeases();

    const updated = store.recordOptimisticTurnOnLease({
      lease_id: lease.lease_id,
      window_ids: activeWinIds,
      delta_utilization: modelSpec.optimistic_turn_cost * 0.5,
      est_tokens: input.event === "Stop" ? 8000 : 4000,
      now_ms: nowMs,
    });
    if (updated) lease = updated;
    evalCtx.invalidateLeases();
  }

  const viewAfterTurn = evaluateAccountQuota(
    account,
    config.defaults,
    evalCtx,
    nowMs,
    windowFilter,
  );
  const windows = viewAfterTurn.windows;
  let thresholds = computeWindowThresholds(windows, config.defaults);
  if (overageCapUsd !== null && viewAfterTurn.inOverageSpendState) {
    const attributed = loadAttributedOverageUsd(paths, account.id, nowMs);
    thresholds = computeOverageDollarThresholds(attributed, overageCapUsd);
  }

  // Lets the live smoke matrix test handoff without spending a real quota.
  const forceDrain = process.env[SMOKE_DRAIN_ENV] === "1" && lease.state === "ACTIVE";
  const transition = resolveLeaseStateTransition(
    forceDrain ? "DRAINING" : lease.state,
    lease.grace_remaining,
    thresholds,
  );

  if (input.event === "PreToolUse") {
    const verdict = decidePreToolUseVerdict({
      accountId: account.id,
      handoffTarget,
      allowGitNoVerify: config.defaults.allow_git_commit_no_verify,
      input,
      transition,
      thresholds,
    });
    setLeaseState(verdict.leaseState, verdict.graceRemaining);
    return verdict;
  }

  setLeaseState(transition.nextState, transition.graceRemaining);

  const notice = buildPostHookNotice({
    accountId: account.id,
    handoffTarget,
    nextState: transition.nextState,
    graceRemaining: transition.graceRemaining,
    thresholds,
  });

  return {
    allow: transition.nextState !== "FUSED",
    leaseState: transition.nextState,
    graceRemaining: transition.graceRemaining,
    maxUtilization: thresholds.maxUtil,
    systemNotice: notice,
  };
}