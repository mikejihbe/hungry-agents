import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { HungryPaths, toSafeFileSlug } from "../paths.js";

export interface OverageLedgerFile {
  version: 1;
  account_id: string;
  period: string;
  attributed_usd: number;
  billed_message_ids: string[];
  updated_at_ms: number;
}

function currentPeriodUtc(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function ledgerPath(paths: HungryPaths, accountId: string): string {
  return join(paths.overageDir, `${toSafeFileSlug(accountId)}.json`);
}

function atomicWriteJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmp, path);
}

function emptyLedger(accountId: string, nowMs: number): OverageLedgerFile {
  return {
    version: 1,
    account_id: accountId,
    period: currentPeriodUtc(nowMs),
    attributed_usd: 0,
    billed_message_ids: [],
    updated_at_ms: nowMs,
  };
}

export function loadOverageLedger(
  paths: HungryPaths,
  accountId: string,
  nowMs: number = Date.now(),
): OverageLedgerFile {
  mkdirSync(paths.overageDir, { recursive: true });
  const path = ledgerPath(paths, accountId);
  if (!existsSync(path)) {
    return emptyLedger(accountId, nowMs);
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as OverageLedgerFile;
    const period = currentPeriodUtc(nowMs);
    if (parsed.period !== period) {
      return emptyLedger(accountId, nowMs);
    }
    return {
      version: 1,
      account_id: accountId,
      period,
      attributed_usd: Number(parsed.attributed_usd ?? 0),
      billed_message_ids: Array.isArray(parsed.billed_message_ids)
        ? parsed.billed_message_ids.map(String)
        : [],
      updated_at_ms: Number(parsed.updated_at_ms ?? nowMs),
    };
  } catch {
    return emptyLedger(accountId, nowMs);
  }
}

export function saveOverageLedger(
  paths: HungryPaths,
  ledger: OverageLedgerFile,
): void {
  mkdirSync(paths.overageDir, { recursive: true });
  atomicWriteJson(ledgerPath(paths, ledger.account_id), ledger);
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
  saveOverageLedger(params.paths, ledger);
  return { attributed_usd: ledger.attributed_usd, recorded: true };
}