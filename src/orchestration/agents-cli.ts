import { existsSync, readFileSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  defaultDeliverForKind,
  AgentsStore,
  openAgentsStore,
  tailLogPath,
} from "./db.js";
import { leasesOnPath, resolveRootLeaseId } from "./root-lease.js";
import {
  buildGlobalAgentsStatusReport,
  buildAgentsStatusReport,
  resolveAgentsContext,
} from "./status.js";
import { deliverNudgeForSpawn, recordPtyAck } from "./deliver.js";
import { execRex, rexServerTarget } from "./terminal-backends/rex-cli.js";
import { DeliverMode, MessageKind, RESULT_OUTCOMES, ResultOutcome } from "./types.js";

export interface AgentsSendOptions {
  to_lease_id: string;
  body: string;
  kind?: MessageKind;
  deliver?: string;
  from_lease_id?: string;
  metadata_json?: string;
}

export interface AgentsPostOptions {
  body: string;
  kind?: MessageKind;
  from_lease_id?: string;
  outcome?: ResultOutcome;
  spawn_id?: string;
  metadata_json?: string;
}

export async function runAgentsSend(
  store: FsStateStore,
  paths: HungryPaths,
  opts: AgentsSendOptions,
): Promise<{
  ok: boolean;
  message_id: string;
  root_lease_id: string;
  terminal_deliver?: { delivered: boolean; detail?: string };
}> {
  const from =
    opts.from_lease_id ?? process.env.HUNGRY_AGENTS_LEASE_ID ?? null;
  if (!from) {
    throw new Error(
      "agents send requires HUNGRY_AGENTS_LEASE_ID or --from-lease",
    );
  }
  const root = resolveRootLeaseId(store, from);
  if (!root) throw new Error(`Unknown sender lease "${from}"`);
  if (!leasesOnPath(store, from, opts.to_lease_id)) {
    throw new Error(
      "Recipient must be the sender's parent or child in the same orchestration tree",
    );
  }

  const kind = opts.kind ?? "context";
  const deliver: DeliverMode =
    (opts.deliver as DeliverMode | undefined) ??
    defaultDeliverForKind(kind);

  let metadata: Record<string, unknown> | undefined;
  if (opts.metadata_json) {
    metadata = JSON.parse(opts.metadata_json) as Record<string, unknown>;
  }

  const agents = openAgentsStore(paths);
  try {
    const row = agents.insertMessage({
      root_lease_id: root,
      from_lease_id: from,
      to_lease_id: opts.to_lease_id,
      kind,
      deliver,
      body: opts.body,
      metadata,
    });

    let terminal_deliver: { delivered: boolean; detail?: string } | undefined;
    if (
      kind === "nudge" &&
      (deliver === "pty" || deliver === "pty_then_hook")
    ) {
      const spawn = agents.getSpawnByChild(opts.to_lease_id);
      if (spawn) {
        terminal_deliver = await deliverNudgeForSpawn(paths, spawn, {
          body: opts.body,
          submit: true,
        });
        recordPtyAck(
          agents,
          row.id,
          terminal_deliver.delivered,
          terminal_deliver.detail,
        );
      } else {
        terminal_deliver = {
          delivered: false,
          detail: "no spawn record for child; hook delivery only",
        };
      }
    }

    return {
      ok: true,
      message_id: row.id,
      root_lease_id: root,
      terminal_deliver,
    };
  } finally {
    agents.close();
  }
}

export function runAgentsPost(
  store: FsStateStore,
  paths: HungryPaths,
  opts: AgentsPostOptions,
): { ok: boolean; message_id: string; root_lease_id: string } {
  const from =
    opts.from_lease_id ?? process.env.HUNGRY_AGENTS_LEASE_ID ?? null;
  if (!from) {
    throw new Error(
      "agents post requires HUNGRY_AGENTS_LEASE_ID or --from-lease",
    );
  }
  const lease = store.getLease(from);
  if (!lease?.parent_lease_id) {
    throw new Error("Current lease has no parent_lease_id; cannot post upward");
  }
  const root = resolveRootLeaseId(store, from);
  if (!root) throw new Error(`Unknown sender lease "${from}"`);

  const kind = opts.kind ?? "status";
  if (kind === "result") {
    if (!opts.outcome || !RESULT_OUTCOMES.includes(opts.outcome)) {
      throw new Error(
        `result posts require --outcome ${RESULT_OUTCOMES.join("|")}`,
      );
    }
  }

  let metadata: Record<string, unknown> = {};
  if (opts.metadata_json) {
    metadata = JSON.parse(opts.metadata_json) as Record<string, unknown>;
  }
  if (opts.outcome) metadata.outcome = opts.outcome;

  const agents = openAgentsStore(paths);
  try {
    const spawn = agents.getSpawnByChild(from);
    if (opts.spawn_id) metadata.spawn_id = opts.spawn_id;
    else if (spawn) metadata.spawn_id = spawn.spawn_id;
    const row = agents.insertMessage({
      root_lease_id: root,
      from_lease_id: from,
      to_lease_id: lease.parent_lease_id,
      kind,
      deliver: defaultDeliverForKind(kind),
      body: opts.body,
      metadata,
    });
    return { ok: true, message_id: row.id, root_lease_id: root };
  } finally {
    agents.close();
  }
}

export function runAgentsStatus(
  store: FsStateStore,
  paths: HungryPaths,
  opts: {
    root_lease_id?: string;
    actor_lease_id?: string;
    all?: boolean;
  },
) {
  const agents = openAgentsStore(paths);
  try {
    if (opts.all) {
      return buildGlobalAgentsStatusReport({ store, paths, agents });
    }
    const ctx = resolveAgentsContext(
      store,
      opts.actor_lease_id ?? process.env.HUNGRY_AGENTS_LEASE_ID ?? null,
      opts.root_lease_id ?? null,
    );
    const parentForUnread = ctx.actor_lease_id ?? ctx.root_lease_id;
    const stream = buildAgentsStatusReport({
      store,
      paths,
      agents,
      root_lease_id: ctx.root_lease_id,
      parent_lease_id_for_unread: parentForUnread,
    });
    return { scope: "root" as const, ...stream };
  } finally {
    agents.close();
  }
}

export function runAgentsTail(
  store: FsStateStore,
  paths: HungryPaths,
  opts: { child_lease_id: string; lines?: number; root_lease_id?: string },
): {
  source: "tail_log" | "rex_capture" | "unavailable";
  path: string | null;
  text: string;
} {
  const child = store.getLease(opts.child_lease_id);
  if (!child) {
    throw new Error(`Child lease "${opts.child_lease_id}" not found`);
  }
  const root =
    opts.root_lease_id ??
    resolveRootLeaseId(store, opts.child_lease_id) ??
    (() => {
      throw new Error("Could not resolve root lease for child");
    })();

  const agents = openAgentsStore(paths);
  let path: string | null;
  let spawnRow: ReturnType<typeof agents.getSpawnByChild> = null;
  try {
    spawnRow = agents.getSpawnByChild(opts.child_lease_id);
    path =
      spawnRow?.tail_log_path ??
      tailLogPath(paths, root, opts.child_lease_id);
  } finally {
    agents.close();
  }

  const maxLines = opts.lines ?? 80;

  if (!existsSync(path)) {
    if (spawnRow?.terminal_backend === "rex" && spawnRow.backend_handle_json) {
      try {
        const handle = JSON.parse(spawnRow.backend_handle_json) as {
          block_id?: unknown;
        };
        const blockId =
          typeof handle.block_id === "string" && handle.block_id.trim()
            ? handle.block_id.trim()
            : null;
        if (blockId) {
          const cap = execRex(paths, [
            ...rexServerTarget(process.env),
            "capture",
            "-b",
            blockId,
            "--trim",
          ]);
          if (cap.status === 0 && cap.stdout.trim()) {
            const lines = cap.stdout.trimEnd().split("\n");
            const tail =
              maxLines > 0 ? lines.slice(-maxLines).join("\n") : lines.join("\n");
            return { source: "rex_capture", path: null, text: tail };
          }
        }
      } catch {
        // fall through to unavailable
      }
    }
    return {
      source: "unavailable",
      path,
      text:
        "No supervisor tail log for this child (fallback). " +
        "Tail is only populated when a terminal backend writes a supervisor ring log (e.g. internal add-on). Inspect children in your terminal UI otherwise.",
    };
  }

  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");
  const tail = lines.slice(-maxLines).join("\n");
  return { source: "tail_log", path, text: tail };
}

export function runAgentsVacuum(
  paths: HungryPaths,
  opts: {
    root_lease_id?: string;
    older_than_days?: number;
    compact?: boolean;
  },
): { messages: number; acks: number; cutoff_ms: number; compacted: boolean } {
  const days = opts.older_than_days ?? 90;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const agents = openAgentsStore(paths);
  try {
    const result = agents.vacuumOlderThan(cutoff, opts.root_lease_id);
    const shouldCompact = opts.compact !== false;
    if (shouldCompact && (result.messages > 0 || result.acks > 0)) {
      agents.compactStore();
    }
    return { ...result, cutoff_ms: cutoff, compacted: shouldCompact };
  } finally {
    agents.close();
  }
}