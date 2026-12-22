import { existsSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { AgentsStore, agentsDbPath, openAgentsStore } from "./db.js";
import { resolveRootLeaseId } from "./root-lease.js";
import { MessageRow } from "./types.js";

const DRAIN_EVENTS = new Set([
  "SessionStart",
  "PreInvocation",
  "PreToolUse",
  "PostToolUse",
  "Stop",
]);

export function agentsContextBlock(messages: MessageRow[]): string {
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

function openAgentsStoreForLease(
  store: FsStateStore,
  paths: HungryPaths,
  leaseId: string,
): { root: string; agents: AgentsStore } | null {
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
    agents:
      dbPath === agentsDbPath(paths)
        ? openAgentsStore(paths)
        : new AgentsStore(dbPath),
  };
}

/**
 * Drains inbox for `leaseId` on hook events. Fast no-op when no DB or no unread mail.
 */
export function drainAgentsForHook(input: {
  leaseId: string;
  event: string;
  store: FsStateStore;
  paths?: HungryPaths;
}): string | undefined {
  if (!DRAIN_EVENTS.has(input.event)) return undefined;

  const paths = input.paths;
  if (!paths) return undefined;

  const opened = openAgentsStoreForLease(input.store, paths, input.leaseId);
  if (!opened) return undefined;

  const { agents } = opened;
  try {
    if (agents.countUnread(input.leaseId) === 0) {
      return undefined;
    }
    const pending = agents.listPendingForHook(input.leaseId);
    if (pending.length === 0) return undefined;
    agents.markHookPresented(pending.map((m) => m.id));
    return agentsContextBlock(pending);
  } finally {
    agents.close();
  }
}