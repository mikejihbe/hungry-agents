/** Errors that say what to do next. */
import { resolveAccountLookup } from "../config/mutate.js";
import type { AccountSpec } from "../types.js";
import { findHelpPage } from "./help-pages.js";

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

/** Append where to read up, when an error came from how the command was typed. */
export function withHelpPointer(err: unknown, argv: string[]): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  const misTyped =
    (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) ||
    /^(Usage:|Unknown |Invalid |Expected )|\brequires? (--|HUNGRY|an explicit)|\bCannot pass both\b|\bmust be /.test(message);
  if (!misTyped || message.includes("--help")) return message;
  const page = findHelpPage(argv);
  return `${message}\n  See: hungry-agents ${page ? `${page} ` : ""}--help`;
}
