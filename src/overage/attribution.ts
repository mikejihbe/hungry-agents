import { accountMaxOverageUsd } from "./account.js";
import { loadOverageLedger, recordOverageTurnUsd } from "./ledger.js";
import { readLatestUsageFromTranscriptSync } from "./transcript.js";
import { costUsdForUsage } from "../pricing/catalog.js";
import { HungryPaths } from "../paths.js";
import { AccountQuotaView } from "../scheduler/account-quota-view.js";
import { FsStateStore } from "../state/fs-store.js";
import { AccountSpec, LeaseRecord } from "../types.js";

export interface OverageAttributionResult {
  attributed_usd: number;
  turn_recorded: boolean;
}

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
  transcriptPath?: string;
  nowMs?: number;
}): OverageAttributionResult {
  const now = params.nowMs ?? Date.now();
  const noTurnRecorded = (): OverageAttributionResult => ({
    attributed_usd: loadOverageLedger(
      params.paths,
      params.account.id,
      now,
    ).attributed_usd,
    turn_recorded: false,
  });

  const cap = accountMaxOverageUsd(params.account);
  if (
    cap === null ||
    !params.quotaView.inOverageSpendState ||
    !params.transcriptPath
  ) {
    return noTurnRecorded();
  }

  const turn = readLatestUsageFromTranscriptSync(params.transcriptPath);
  // Leases persisted before `billed_message_ids` existed (e.g. read via
  // `listAllLeases`, which does not backfill) must not throw here.
  const billedIds = Array.isArray(params.lease.billed_message_ids)
    ? params.lease.billed_message_ids
    : [];
  if (!turn || billedIds.includes(turn.message_id)) {
    return noTurnRecorded();
  }

  const usd = costUsdForUsage(turn.model, turn.usage, params.paths);
  const recorded = recordOverageTurnUsd({
    paths: params.paths,
    accountId: params.account.id,
    messageId: turn.message_id,
    usd,
    nowMs: now,
  });

  params.store.updateLease(params.lease.lease_id, (l) => {
    if (!Array.isArray(l.billed_message_ids)) {
      l.billed_message_ids = [];
    }
    l.billed_message_ids.push(turn.message_id);
  });

  return {
    attributed_usd: recorded.attributed_usd,
    turn_recorded: recorded.recorded,
  };
}

export function loadAttributedOverageUsd(
  paths: HungryPaths,
  accountId: string,
  nowMs?: number,
): number {
  return loadOverageLedger(paths, accountId, nowMs).attributed_usd;
}