/** Errors that say what to do next. */
import { resolveAccountLookup } from "../config/mutate.js";
import type { AccountSpec } from "../types.js";

export function requireAccount(accounts: AccountSpec[], query: string): AccountSpec {
  const found = resolveAccountLookup(accounts, query);
  if (found) return found;
  throw new Error(
    accounts.length === 0
      ? `Account "${query}" not found: there are no accounts yet.\n  Add one: hungry-agents login <cli> <name>`
      : `Account "${query}" not found.\n  Accounts: ${accounts.map((a) => a.id).join(", ")}`,
  );
}

export function leaseNotFound(id: string, label = "Lease"): Error {
  return new Error(`${label} "${id}" not found.\n  See sessions: hungry-agents agents status --all --done`);
}
