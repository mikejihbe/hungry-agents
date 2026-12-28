import { existsSync, readFileSync } from "node:fs";
import type { HungryPaths } from "../paths.js";
import type { FsStateStore } from "../state/fs-store.js";
import { openAgentsStore, tailLogPath, withAgentsStore } from "./db.js";
import { leasesOnPath, resolveRootLeaseId } from "./root-lease.js";
import { buildAgentsStatusReport, buildGlobalAgentsStatusReport, resolveAgentsContext } from "./status.js";
import { deliverNudgeForSpawn, resolveTerminalBackend } from "./terminal-backends/registry.js";
import { parseHandle, type TerminalNudgeResult } from "./terminal-backends/types.js";
import { type DeliverMode, type MessageKind, RESULT_OUTCOMES, type ResultOutcome } from "./types.js";

function resolveSender(command: string, fromLeaseId: string | undefined): string {
  const from = fromLeaseId ?? process.env["HUNGRY_AGENTS_LEASE_ID"];
  if (!from) throw new Error(`${command} requires HUNGRY_AGENTS_LEASE_ID or --from-lease`);
  return from;
}

function rootOf(store: FsStateStore, from: string): string {
  const root = resolveRootLeaseId(store, from);
  if (!root) throw new Error(`Unknown sender lease "${from}"`);
  return root;
}

const parseMetadata = (json: string | undefined): Record<string, unknown> | undefined =>
  json ? (JSON.parse(json) as Record<string, unknown>) : undefined;

/** A nudge is typed into the child's terminal when it has one; everything else waits for a hook. */
const defaultDelivery = (kind: MessageKind): DeliverMode => (kind === "nudge" ? "pty_then_hook" : "hook");

export async function runAgentsSend(
  store: FsStateStore,
  paths: HungryPaths,
  opts: {
    to_lease_id: string;
    body: string;
    kind?: MessageKind | undefined;
    deliver?: DeliverMode | undefined;
    from_lease_id?: string | undefined;
    metadata_json?: string | undefined;
  },
): Promise<{ ok: boolean; message_id: string; root_lease_id: string; terminal_deliver?: TerminalNudgeResult }> {
  const { to_lease_id, body, kind = "context", deliver = defaultDelivery(kind) } = opts;
  const from = resolveSender("agents send", opts.from_lease_id);
  const root = rootOf(store, from);
  if (!leasesOnPath(store, from, to_lease_id)) {
    throw new Error("Recipient must be the sender's parent or child in the same orchestration tree");
  }
  const metadata = parseMetadata(opts.metadata_json);

  const agents = openAgentsStore(paths);
  try {
    const { id } = agents.insertMessage({
      root_lease_id: root,
      from_lease_id: from,
      to_lease_id,
      kind,
      deliver,
      body,
      metadata,
    });
    const sent = { ok: true, message_id: id, root_lease_id: root };
    if (kind !== "nudge" || deliver === "hook") return sent;
    const spawn = agents.getSpawnByChild(to_lease_id);
    if (!spawn) {
      const detail = "no spawn record for child; hook delivery only";
      return { ...sent, terminal_deliver: { delivered: false, detail } };
    }
    const terminal_deliver = await deliverNudgeForSpawn(paths, spawn, { body, submit: true });
    agents.insertAck(id, terminal_deliver.delivered ? "pty_injected" : "pty_failed", terminal_deliver.detail);
    return { ...sent, terminal_deliver };
  } finally {
    agents.close();
  }
}

export function runAgentsPost(
  store: FsStateStore,
  paths: HungryPaths,
  opts: {
    body: string;
    kind?: MessageKind | undefined;
    from_lease_id?: string | undefined;
    outcome?: ResultOutcome | undefined;
    spawn_id?: string | undefined;
    metadata_json?: string | undefined;
  },
): { ok: boolean; message_id: string; root_lease_id: string } {
  const { body, outcome, kind = "status" } = opts;
  const from = resolveSender("agents post", opts.from_lease_id);
  const parent = store.getLease(from)?.parent_lease_id;
  if (!parent) throw new Error("Current lease has no parent_lease_id; cannot post upward");
  const root = rootOf(store, from);
  if (kind === "result" && (!outcome || !RESULT_OUTCOMES.includes(outcome))) {
    throw new Error(`result posts require --outcome ${RESULT_OUTCOMES.join("|")}`);
  }
  const metadata = { ...parseMetadata(opts.metadata_json), ...(outcome ? { outcome } : {}) };
  return withAgentsStore(paths, (agents) => {
    const spawnId = opts.spawn_id || agents.getSpawnByChild(from)?.spawn_id;
    const { id } = agents.insertMessage({
      root_lease_id: root,
      from_lease_id: from,
      to_lease_id: parent,
      kind,
      deliver: defaultDelivery(kind),
      body,
      metadata: { ...metadata, ...(spawnId ? { spawn_id: spawnId } : {}) },
    });
    return { ok: true, message_id: id, root_lease_id: root };
  });
}

export function runAgentsStatus(
  store: FsStateStore,
  paths: HungryPaths,
  opts: { root_lease_id?: string | undefined; actor_lease_id?: string; all?: boolean | undefined },
) {
  return withAgentsStore(paths, (agents) => {
    if (opts.all) return buildGlobalAgentsStatusReport({ store, paths, agents });
    const actor = opts.actor_lease_id ?? process.env["HUNGRY_AGENTS_LEASE_ID"] ?? null;
    const { root_lease_id, actor_lease_id } = resolveAgentsContext(store, actor, opts.root_lease_id ?? null);
    const parent_lease_id_for_unread = actor_lease_id ?? root_lease_id;
    return {
      scope: "root" as const,
      ...buildAgentsStatusReport({ store, paths, agents, root_lease_id, parent_lease_id_for_unread }),
    };
  });
}

export function runAgentsTail(
  store: FsStateStore,
  paths: HungryPaths,
  opts: { child_lease_id: string; lines?: number | undefined; root_lease_id?: string | undefined },
): { source: "tail_log" | "rex_capture" | "unavailable"; path: string | null; text: string } {
  const { child_lease_id: child, lines = 80 } = opts;
  if (!store.getLease(child)) throw new Error(`Child lease "${child}" not found`);
  const root = opts.root_lease_id ?? resolveRootLeaseId(store, child);
  if (!root) throw new Error("Could not resolve root lease for child");

  const spawn = withAgentsStore(paths, (agents) => agents.getSpawnByChild(child));
  const path = spawn?.tail_log_path ?? tailLogPath(paths, root, child);
  if (existsSync(path)) {
    return { source: "tail_log", path, text: readFileSync(path, "utf8").split("\n").slice(-lines).join("\n") };
  }
  if (spawn) {
    const backend = resolveTerminalBackend(spawn.terminal_backend);
    const text = backend.readTail?.(paths, parseHandle(spawn.backend_handle_json), lines);
    if (text) return { source: "rex_capture", path: null, text };
  }
  return {
    source: "unavailable",
    path,
    text:
      "No supervisor tail log for this child (fallback). " +
      "Tail is only populated when a terminal backend writes a supervisor ring log (e.g. internal add-on). Inspect children in your terminal UI otherwise.",
  };
}

export function runAgentsVacuum(
  paths: HungryPaths,
  opts: { root_lease_id?: string | undefined; older_than_days?: number | undefined; compact?: boolean },
): { messages: number; acks: number; cutoff_ms: number; compacted: boolean } {
  const { older_than_days: days = 90, compact = true } = opts;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  return withAgentsStore(paths, (agents) => {
    const deleted = agents.vacuumOlderThan(cutoff, opts.root_lease_id);
    if (compact && deleted.messages > 0) agents.compactStore();
    return { ...deleted, cutoff_ms: cutoff, compacted: compact };
  });
}
