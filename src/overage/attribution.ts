import type { HungryPaths } from "../paths.js";
import { costUsdForUsage } from "../pricing/catalog.js";
import type { AccountQuotaView } from "../scheduler/account-quota-view.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { AccountSpec, LeaseRecord } from "../types.js";
import { accountMaxOverageUsd } from "./account.js";
import { loadOverageLedger, recordOverageTurnUsd } from "./ledger.js";
import { readUsageFromTranscriptSync } from "./transcript.js";

/**
 * Adds each new transcript turn to the account's monthly ledger while the quota
 * view shows paid-overflow state. Turns seen before then are marked, not billed.
 */
export function attributeOverageTurn(params: {
  paths: HungryPaths;
  store: FsStateStore;
  account: AccountSpec;
  lease: LeaseRecord;
  quotaView: AccountQuotaView;
  transcriptPath?: string | undefined;
  nowMs?: number;
}): { attributed_usd: number; turn_recorded: boolean } {
  const { paths, store, account, lease, nowMs = Date.now() } = params;
  const budgeted = accountMaxOverageUsd(account) !== null;
  const seen = new Set(lease.billed_message_ids);
  // Turns from before this stint are another account's, or an older conversation's.
  const turns = (budgeted && params.transcriptPath ? readUsageFromTranscriptSync(params.transcriptPath) : []).filter(
    (turn) => !seen.has(turn.message_id) && !(turn.at_ms < lease.started_at_ms),
  );
  let turn_recorded = false;
  for (const turn of params.quotaView.inOverageSpendState ? turns : []) {
    const usd = costUsdForUsage(turn.model, turn.usage, paths);
    const { recorded } = recordOverageTurnUsd({ paths, accountId: account.id, messageId: turn.message_id, usd, nowMs });
    turn_recorded ||= recorded;
  }
  if (turns.length) {
    store.updateLease(lease.lease_id, (l) => l.billed_message_ids.push(...turns.map((turn) => turn.message_id)));
  }
  return { attributed_usd: loadOverageLedger(paths, account.id, nowMs).attributed_usd, turn_recorded };
}
