import type { AccountSpec } from "../types.js";

/** Monthly paid-overflow budget in USD; null when included-quota-only. */
export function accountMaxOverageUsd({ max_overage_usd: budget }: AccountSpec): number | null {
  return budget && Number.isFinite(budget) && budget > 0 ? budget : null;
}
