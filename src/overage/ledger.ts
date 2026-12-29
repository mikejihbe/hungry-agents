import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type HungryPaths, toSafeFileSlug } from "../paths.js";
import { underLock } from "../state/file-lock.js";
import { atomicWriteJson } from "../state/fs-store.js";

interface OverageLedgerFile {
  version: 1;
  account_id: string;
  /** The UTC month it covers, such as `2026-12`. */
  period: string;
  attributed_usd: number;
  billed_message_ids: string[];
  updated_at_ms: number;
}

function ledgerPath(paths: HungryPaths, accountId: string): string {
  return join(paths.overageDir, `${toSafeFileSlug(accountId)}.json`);
}

/** This month's paid spend; a missing, corrupt or older ledger counts as none. */
export function loadOverageLedger(
  paths: HungryPaths,
  accountId: string,
  nowMs: number = Date.now(),
): OverageLedgerFile {
  const period = new Date(nowMs).toISOString().slice(0, 7);
  let saved: Partial<OverageLedgerFile> = {};
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath(paths, accountId), "utf8")) as OverageLedgerFile;
    if (parsed.period === period) saved = parsed;
  } catch {
    // nothing spent yet
  }
  return {
    version: 1,
    account_id: accountId,
    period,
    attributed_usd: Number(saved.attributed_usd ?? 0),
    billed_message_ids: Array.isArray(saved.billed_message_ids) ? saved.billed_message_ids.map(String) : [],
    updated_at_ms: Number(saved.updated_at_ms ?? nowMs),
  };
}

/**
 * Records API-list-price USD for a completed turn if message_id is new.
 * Returns the updated attributed total.
 */
export function recordOverageTurnUsd(params: {
  paths: HungryPaths;
  accountId: string;
  messageId: string;
  usd: number;
  nowMs?: number;
}): { attributed_usd: number; recorded: boolean } {
  const now = params.nowMs ?? Date.now();
  const path = ledgerPath(params.paths, params.accountId);
  // Sessions on one account share a ledger.
  return underLock(path, () => {
    const ledger = loadOverageLedger(params.paths, params.accountId, now);
    if (ledger.billed_message_ids.includes(params.messageId)) {
      return { attributed_usd: ledger.attributed_usd, recorded: false };
    }
    ledger.billed_message_ids.push(params.messageId);
    if (ledger.billed_message_ids.length > 4000) {
      ledger.billed_message_ids = ledger.billed_message_ids.slice(-2000);
    }
    ledger.attributed_usd += Math.max(0, params.usd);
    ledger.updated_at_ms = now;
    atomicWriteJson(path, ledger);
    return { attributed_usd: ledger.attributed_usd, recorded: true };
  });
}
