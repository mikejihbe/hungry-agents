import { accountMaxOverageUsd } from "../overage/account.js";
import { attributeOverageTurn } from "../overage/attribution.js";
import { loadOverageLedger } from "../overage/ledger.js";
import type { HungryPaths } from "../paths.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { AccountSpec, HungryConfig, LeaseRecord, LeaseState } from "../types.js";
import { evaluateAccountQuota } from "./account-quota-view.js";
import { StoreEvaluationContext } from "./evaluation-context.js";
import {
  buildPostHookNotice,
  computeOverageDollarThresholds,
  computeWindowThresholds,
  decidePreToolUseVerdict,
  isQuotaSpent,
  resolveLeaseStateTransition,
} from "./rollover-policy.js";
import type { HookVerdict, LeaseStateTransition, NormalizedHookInput } from "./rollover-types.js";
import { detectHarnessQuotaExhaustion } from "./quota-signal.js";

/** Set by the smoke matrix to have a child's lease treated as draining. */
export const SMOKE_DRAIN_ENV = "HUNGRY_AGENTS_SMOKE_DRAIN";

/** A hook event of a session we manage, and what it is judged by. */
interface ManagedEvent {
  config: HungryConfig;
  store: FsStateStore;
  input: NormalizedHookInput;
  paths: HungryPaths;
  nowMs: number;
  lease: LeaseRecord;
  account: AccountSpec;
}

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
  const lease = store.getLease(input.leaseId);
  if (!lease || lease.state === "EXITED") return unmanaged(lease?.state ?? "ACTIVE", 0);
  const account = config.accounts.find((a) => a.id === lease.account_id);
  if (!account) return unmanaged(lease.state, lease.grace_remaining);
  return judgeManagedEvent({ config, store, input, paths, nowMs, lease, account });
}

function judgeManagedEvent(managed: ManagedEvent): HookVerdict {
  const { config, store, input, paths, nowMs, account } = managed;
  let { lease } = managed;
  const leaseId = lease.lease_id;
  const modelSpec = account.models[lease.model_tier ?? lease.tier];
  const windowIds = modelSpec?.windows ?? account.windows.map((w) => w.id);
  const handoffTarget = store.handoffFilePath(leaseId);
  const turnEnded = input.event === "Stop" || input.event === "StopFailure";
  const evaluateQuota = () =>
    evaluateAccountQuota(account, config.defaults, new StoreEvaluationContext(store), nowMs, modelSpec?.windows);

  const settle = (verdict: HookVerdict): HookVerdict => {
    store.updateLease(leaseId, (l) => {
      // Work after a finished turn is a new request. One that used no tool shows only in the quota it ran out of.
      const ranOut = isQuotaSpent(verdict.leaseState) && l.state !== verdict.leaseState;
      if (l.turn_ended_at_ms && (!turnEnded || ranOut)) delete l.finished;
      l.state = verdict.leaseState;
      l.grace_remaining = verdict.graceRemaining;
      l.heartbeat_at_ms = nowMs;
      if (turnEnded) l.turn_ended_at_ms = nowMs;
      // Claude also sends SessionStart for /clear and /compact, with no turn to follow.
      else if (input.event !== "SessionStart") delete l.turn_ended_at_ms;
    });
    return verdict;
  };
  const withNotice = (transition: LeaseStateTransition, maxUtilization: number, summary: string): HookVerdict => ({
    allow: transition.nextState !== "ROLLING_OVER",
    leaseState: transition.nextState,
    graceRemaining: transition.graceRemaining,
    maxUtilization,
    systemNotice: buildPostHookNotice({ accountId: account.id, handoffTarget, transition, summary }),
  });

  const exhausted = detectHarnessQuotaExhaustion({ account, activeWindowIds: windowIds, input, nowMs });
  if (exhausted) {
    // No event may follow this one, so neither write waits on the other. The lease goes first: it moves the session.
    try {
      return settle(withNotice({ nextState: "ROLLING_OVER", graceRemaining: 0 }, 1, exhausted.summary));
    } finally {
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
    }
  }

  if ((input.event === "PostToolUse" || input.event === "Stop") && modelSpec) {
    // Without a budget there is nothing to attribute, and the evaluation scans every lease.
    if (accountMaxOverageUsd(account) !== null) {
      attributeOverageTurn({
        paths,
        store,
        account,
        lease,
        quotaView: evaluateQuota(),
        transcriptPath: input.transcriptPath,
        nowMs,
      });
    }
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
  // Lets the live smoke matrix test handoff without spending a real quota. Only as
  // the turn ends: a warning any earlier gets a handoff written before Stop can ask.
  const forceDrain = input.event === "Stop" && process.env[SMOKE_DRAIN_ENV] === "1" && lease.state === "ACTIVE";
  const state = forceDrain ? "DRAINING" : lease.state;
  const transition = resolveLeaseStateTransition(state, lease.grace_remaining, thresholds);
  if (input.event !== "PreToolUse") return settle(withNotice(transition, thresholds.maxUtil, thresholds.summary));
  return settle(
    decidePreToolUseVerdict({
      accountId: account.id,
      handoffTarget,
      allowGitNoVerify: config.defaults.allow_git_commit_no_verify,
      input,
      transition,
      thresholds,
    }),
  );
}
