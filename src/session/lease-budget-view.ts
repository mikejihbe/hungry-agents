import type { HungryConfig } from "../types.js";
import { evaluateAccountWindows } from "../scheduler/engine.js";
import { FsStateStore } from "../state/fs-store.js";
import { isQuotaSpent } from "../scheduler/rollover-policy.js";

export interface LeaseBudgetView {
  managed: boolean;
  note?: string;
  lease_id?: string;
  account_id?: string;
  cli?: string;
  tier?: string;
  state?: string;
  grace_remaining?: number;
  handoff_file?: string;
  should_wrap_up_now?: boolean;
  windows?: ReturnType<typeof evaluateAccountWindows>;
}

export function buildLeaseBudgetView(
  config: HungryConfig,
  store: FsStateStore,
  leaseId: string | null,
): LeaseBudgetView {
  if (!leaseId) {
    return {
      managed: false,
      note: "Session is not attached to an active hungry-agents lease.",
    };
  }
  const lease = store.getLease(leaseId);
  if (!lease) {
    return {
      managed: false,
      note: `Lease "${leaseId}" not found.`,
    };
  }
  const account = config.accounts.find((a) => a.id === lease.account_id);
  const windows = account
    ? evaluateAccountWindows(
        account,
        config.defaults,
        store,
        Date.now(),
        account.models[lease.model_tier ?? lease.tier]?.windows,
      )
    : [];
  return {
    managed: true,
    lease_id: lease.lease_id,
    account_id: lease.account_id,
    cli: lease.cli,
    tier: lease.tier,
    state: lease.state,
    grace_remaining: lease.grace_remaining,
    handoff_file: store.handoffFilePath(lease.lease_id),
    should_wrap_up_now:
      lease.state === "DRAINING" || isQuotaSpent(lease.state),
    windows,
  };
}