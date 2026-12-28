import type { HungryPaths } from "../paths.js";
import { costUsdForUsage } from "../pricing/catalog.js";
import type { AccountQuotaView } from "../scheduler/account-quota-view.js";
import type { FsStateStore } from "../state/fs-store.js";
import type { AccountSpec, LeaseRecord } from "../types.js";
import { accountMaxOverageUsd } from "./account.js";
import { loadOverageLedger, recordOverageTurnUsd } from "./ledger.js";
import { readLatestUsageFromTranscriptSync } from "./transcript.js";

/**
 * When the quota view shows paid-overflow state, price the latest transcript turn
 * and append it to the account's monthly attribution ledger.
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
  const paying = accountMaxOverageUsd(account) !== null && params.quotaView.inOverageSpendState;
  const turn = paying && params.transcriptPath ? readLatestUsageFromTranscriptSync(params.transcriptPath) : null;
  if (!turn || lease.billed_message_ids?.includes(turn.message_id)) {
    return { attributed_usd: loadOverageLedger(paths, account.id, nowMs).attributed_usd, turn_recorded: false };
  }
  const { attributed_usd, recorded } = recordOverageTurnUsd({
    paths,
    accountId: account.id,
    messageId: turn.message_id,
    usd: costUsdForUsage(turn.model, turn.usage, paths),
    nowMs,
  });
  store.updateLease(lease.lease_id, (l) => l.billed_message_ids.push(turn.message_id));
  return { attributed_usd, turn_recorded: recorded };
}
