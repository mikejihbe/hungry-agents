import { AccountSpec } from "../types.js";

/** Monthly paid-overflow budget in USD; null when included-quota-only. */
export function accountMaxOverageUsd(account: AccountSpec): number | null {
  const maxOverage = account.max_overage_usd;
  if (
    maxOverage === null ||
    maxOverage === undefined ||
    !Number.isFinite(maxOverage) ||
    maxOverage <= 0
  ) {
    return null;
  }
  return maxOverage;
}
