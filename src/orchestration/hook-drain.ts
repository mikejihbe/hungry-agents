import { existsSync } from "node:fs";
import type { HungryPaths } from "../paths.js";
import type { FsStateStore } from "../state/fs-store.js";
import { AgentsStore, agentsDbPath } from "./db.js";
import { resolveRootLeaseId } from "./root-lease.js";
import type { MessageRow } from "./types.js";

const DRAIN_EVENTS = new Set(["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"]);

export function agentsContextBlock(messages: MessageRow[]): string {
  if (messages.length === 0) return "";
  const lines = messages.map((m) => {
    const meta = m.metadata_json && m.metadata_json !== "null" ? ` (${m.metadata_json})` : "";
    return `- **${m.kind}** from \`${m.from_lease_id.slice(0, 8)}…\`: ${m.body}${meta}`;
  });
  return `[hungry-agents overseer] ${messages.length} unread message(s):\n${lines.join("\n")}`;
}

/** Takes the unread mail for `leaseId`. Does nothing, fast, when there is no database yet. */
export function drainAgentsForHook(input: {
  leaseId: string;
  event: string;
  store: FsStateStore;
  paths: HungryPaths;
}): string | undefined {
  const { leaseId, event, store, paths } = input;
  if (!DRAIN_EVENTS.has(event)) return undefined;
  const dbPath = [process.env["HUNGRY_AGENTS_AGENTS_DB"], agentsDbPath(paths)].find((path) => path && existsSync(path));
  if (!dbPath) return undefined;
  if (!process.env["HUNGRY_AGENTS_ROOT_LEASE_ID"] && !resolveRootLeaseId(store, leaseId)) return undefined;
  const agents = new AgentsStore(dbPath);
  try {
    const pending = agents.listPendingForHook(leaseId);
    if (pending.length === 0) return undefined;
    agents.markHookPresented(pending.map((m) => m.id));
    return agentsContextBlock(pending);
  } finally {
    agents.close();
  }
}
