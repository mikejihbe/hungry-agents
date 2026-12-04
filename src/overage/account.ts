import { AccountSpec } from "../types.js";

/** Monthly paid-overflow budget in USD; null when included-quota-only. */
export function accountMaxOverageUsd(account: AccountSpec): number | null {
  const v = account.max_overage_usd;
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) {
    return null;
  }
  return v;
}

export function accountAllowsPaidOverage(account: AccountSpec): boolean {
  return accountMaxOverageUsd(account) !== null;
}