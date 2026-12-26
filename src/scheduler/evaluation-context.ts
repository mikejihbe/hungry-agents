import { AccountQuotaFile, LeaseRecord, StoredWindowQuote } from "../types.js";
import { FsStateStore } from "../state/fs-store.js";

/**
 * Batches lease listings and per-account quota file reads for one routing or hook pass.
 */
export class StoreEvaluationContext {
  private leases: LeaseRecord[] | null = null;
  private readonly quotaByAccount = new Map<string, AccountQuotaFile | null>();

  constructor(readonly store: FsStateStore) {}

  invalidateLeases(): void {
    this.leases = null;
  }

  allLeases(): LeaseRecord[] {
    if (!this.leases) {
      this.leases = this.store.listAllLeases();
    }
    return this.leases;
  }

  quotaFile(accountId: string): AccountQuotaFile | null {
    if (!this.quotaByAccount.has(accountId)) {
      this.quotaByAccount.set(
        accountId,
        this.store.getAccountQuotaFile(accountId),
      );
    }
    return this.quotaByAccount.get(accountId) ?? null;
  }

  windowQuote(accountId: string, windowId: string): StoredWindowQuote | null {
    const file = this.quotaFile(accountId);
    return file?.windows[windowId] ?? null;
  }

  optimisticDelta(
    accountId: string,
    windowId: string,
    probedAtMs: number = 0,
  ): number {
    let sum = 0;
    for (const lease of this.allLeases()) {
      for (const turn of lease.turns) {
        if ((turn.account_id ?? lease.account_id) !== accountId) continue;
        if (turn.at_ms > probedAtMs && turn.window_ids.includes(windowId)) {
          sum += turn.delta_utilization;
        }
      }
    }
    return sum;
  }
}
