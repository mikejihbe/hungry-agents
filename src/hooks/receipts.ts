import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HungryPaths, toSafeFileSlug } from "../paths.js";

/**
 * Proof that a harness really called our hooks, and what it sent. Files on disk
 * only show what we installed; a harness can ignore them without saying so.
 * Only field names are kept, never values.
 */
export interface HookReceipt {
  at_ms: number;
  event: string;
  /** Field paths the harness sent on stdin. */
  payload_keys: string[];
  /** Field paths we answered with. */
  reply_keys: string[];
  tool?: string;
}

function receiptFile(paths: HungryPaths, leaseId: string): string {
  return join(paths.stateDir, "hook-receipts", `${toSafeFileSlug(leaseId)}.jsonl`);
}

/** Field paths two levels deep: enough to notice a harness renaming a field. */
export function keyPaths(json: string): string[] {
  let root: unknown;
  try {
    root = JSON.parse(json);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (value: unknown, prefix: string, depth: number): void => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      out.push(prefix + key);
      if (depth > 0) walk(child, `${prefix}${key}.`, depth - 1);
    }
  };
  walk(root, "", 1);
  return out.sort();
}

export function recordHookReceipt(
  paths: HungryPaths,
  leaseId: string,
  receipt: Omit<HookReceipt, "at_ms">,
): void {
  try {
    const file = receiptFile(paths, leaseId);
    mkdirSync(join(file, ".."), { recursive: true });
    appendFileSync(file, JSON.stringify({ at_ms: Date.now(), ...receipt }) + "\n");
  } catch {
    // A receipt is only evidence; it must never change what the hook does.
  }
}

export function readHookReceipts(
  paths: HungryPaths,
  leaseId: string,
): HookReceipt[] {
  let text: string;
  try {
    text = readFileSync(receiptFile(paths, leaseId), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as HookReceipt];
    } catch {
      return [];
    }
  });
}
