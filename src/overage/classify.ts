import { WindowEvaluation } from "../types.js";

/**
 * True when subscription windows are pinned at or past 100% included utilization,
 * so provider billing is expected to be API-priced (usage credits / wallet).
 */
export function isOverageSpendState(windows: WindowEvaluation[]): boolean {
  return windows.some((w) => {
    if (w.probe_status !== "ok" && w.probe_status !== "missing") {
      return false;
    }
    return (
      w.probed_utilization >= 1.0 ||
      (w.effective_utilization >= w.hard_limit && w.probed_utilization >= 0.99)
    );
  });
}

export function overageSpendWarnUsd(maxOverageUsd: number): number {
  return Math.max(0, Math.min(maxOverageUsd * 0.85, maxOverageUsd - 2));
}

export function overageSpendFuseUsd(maxOverageUsd: number): number {
  return Math.max(0, maxOverageUsd);
}