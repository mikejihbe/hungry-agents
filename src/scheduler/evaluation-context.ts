import type { AccountQuotaFile, LeaseRecord, StoredWindowQuote } from "../types.js";
import { FsStateStore } from "../state/fs-store.js";

/**
 * Batches lease listings and per-account quota file reads for one routing or hook pass.
 */
export class StoreEvaluationContext {
  private leases: LeaseRecord[] | null = null;
  private readonly quotaByAccount = new Map<string, AccountQuotaFile | null>();

  constructor(readonly store: FsStateStore) {}

  private allLeases(): LeaseRecord[] {
    return (this.leases ??= this.store.listAllLeases());
  }

  /** As `FsStateStore.getActiveLeases` counts them, from this pass's one listing. */
  activeLeaseCount(accountId: string): number {
    return this.allLeases().filter(
      (l) => l.account_id === accountId && l.state !== "EXITED" && !l.between_accounts,
    ).length;
  }

  quotaFile(accountId: string): AccountQuotaFile | null {
    if (!this.quotaByAccount.has(accountId)) {
      this.quotaByAccount.set(accountId, this.store.getAccountQuotaFile(accountId));
    }
    return this.quotaByAccount.get(accountId) ?? null;
  }

  windowQuote(accountId: string, windowId: string): StoredWindowQuote | null {
    return this.quotaFile(accountId)?.windows[windowId] ?? null;
  }

  /** Estimated use since `sinceMs`, summed over every session's recorded turns. */
  optimisticDelta(accountId: string, windowId: string, sinceMs: number): number {
    return this.allLeases()
      .flatMap((lease) => lease.turns.filter((turn) => (turn.account_id ?? lease.account_id) === accountId))
      .filter((turn) => turn.at_ms > sinceMs && turn.window_ids.includes(windowId))
      .reduce((sum, turn) => sum + turn.delta_utilization, 0);
  }
}
