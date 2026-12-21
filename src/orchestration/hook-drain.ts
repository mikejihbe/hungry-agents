import { existsSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { AgentsStore, agentsDbPath, openAgentsStore } from "./db.js";
import { resolveRootLeaseId } from "./root-lease.js";
import { MessageRow } from "./types.js";

const DRAIN_EVENTS = new Set([
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  "Stop",
]);

export function mailboxContextBlock(messages: MessageRow[]): string {
  if (messages.length === 0) return "";
  const lines = messages.map((m) => {
    const meta =
      m.metadata_json && m.metadata_json !== "null"
        ? ` (${m.metadata_json})`
        : "";
    return `- **${m.kind}** from \`${m.from_lease_id.slice(0, 8)}…\`: ${m.body}${meta}`;
  });
  return (
    `[hungry-agents overseer] ${messages.length} unread message(s):\n` +
    lines.join("\n")
  );
}

function openMailboxForLease(
  store: FsStateStore,
  paths: HungryPaths,
  leaseId: string,
): { root: string; mailbox: AgentsStore } | null {
  const envDb = process.env.HUNGRY_AGENTS_AGENTS_DB;
  const root =
    process.env.HUNGRY_AGENTS_ROOT_LEASE_ID ??
    resolveRootLeaseId(store, leaseId);
  if (!root) return null;

  const dbPath =
    envDb && existsSync(envDb) ? envDb : agentsDbPath(paths);
  if (!existsSync(dbPath)) {
    return null;
  }
  return {
    root,
    mailbox:
      dbPath === agentsDbPath(paths)
        ? openAgentsStore(paths)
        : new AgentsStore(dbPath),
  };
}

/**
 * Drains inbox for `leaseId` on hook events. Fast no-op when no DB or no unread mail.
 */
export function drainMailboxForHook(input: {
  leaseId: string;
  event: string;
  store: FsStateStore;
  paths?: HungryPaths;
}): string | undefined {
  if (!DRAIN_EVENTS.has(input.event)) return undefined;

  const paths = input.paths;
  if (!paths) return undefined;

  const opened = openMailboxForLease(input.store, paths, input.leaseId);
  if (!opened) return undefined;

  const { mailbox } = opened;
  try {
    if (mailbox.countUnread(input.leaseId) === 0) {
      return undefined;
    }
    const pending = mailbox.listPendingForHook(input.leaseId);
    if (pending.length === 0) return undefined;
    mailbox.markHookPresented(pending.map((m) => m.id));
    return mailboxContextBlock(pending);
  } finally {
    mailbox.close();
  }
}