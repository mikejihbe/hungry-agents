import { existsSync, readFileSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  defaultDeliverForKind,
  MailboxStore,
  openMailbox,
  tailLogPath,
} from "./db.js";
import { leasesOnPath, resolveRootLeaseId } from "./root-lease.js";
import {
  buildGlobalMailboxStatusReport,
  buildMailboxStatusReport,
  resolveMailboxContext,
} from "./status.js";
import { deliverNudgeForSpawn, recordPtyAck } from "./deliver.js";
import { DeliverMode, MessageKind, RESULT_OUTCOMES, ResultOutcome } from "./types.js";

export interface MailboxSendOptions {
  to_lease_id: string;
  body: string;
  kind?: MessageKind;
  deliver?: string;
  from_lease_id?: string;
  metadata_json?: string;
}

export interface MailboxPostOptions {
  body: string;
  kind?: MessageKind;
  from_lease_id?: string;
  outcome?: ResultOutcome;
  spawn_id?: string;
  metadata_json?: string;
}

export async function runMailboxSend(
  store: FsStateStore,
  paths: HungryPaths,
  opts: MailboxSendOptions,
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
      "mailbox send requires HUNGRY_AGENTS_LEASE_ID or --from-lease",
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

  const mailbox = openMailbox(paths);
  try {
    const row = mailbox.insertMessage({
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
      const spawn = mailbox.getSpawnByChild(opts.to_lease_id);
      if (spawn) {
        terminal_deliver = await deliverNudgeForSpawn(paths, spawn, {
          body: opts.body,
          submit: true,
        });
        recordPtyAck(
          mailbox,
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
    mailbox.close();
  }
}

export function runMailboxPost(
  store: FsStateStore,
  paths: HungryPaths,
  opts: MailboxPostOptions,
): { ok: boolean; message_id: string; root_lease_id: string } {
  const from =
    opts.from_lease_id ?? process.env.HUNGRY_AGENTS_LEASE_ID ?? null;
  if (!from) {
    throw new Error(
      "mailbox post requires HUNGRY_AGENTS_LEASE_ID or --from-lease",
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

  const mailbox = openMailbox(paths);
  try {
    const spawn = mailbox.getSpawnByChild(from);
    if (opts.spawn_id) metadata.spawn_id = opts.spawn_id;
    else if (spawn) metadata.spawn_id = spawn.spawn_id;
    const row = mailbox.insertMessage({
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
    mailbox.close();
  }
}

export function runMailboxStatus(
  store: FsStateStore,
  paths: HungryPaths,
  opts: {
    root_lease_id?: string;
    actor_lease_id?: string;
    all?: boolean;
  },
) {
  const mailbox = openMailbox(paths);
  try {
    if (opts.all) {
      return buildGlobalMailboxStatusReport({ store, paths, mailbox });
    }
    const ctx = resolveMailboxContext(
      store,
      opts.actor_lease_id ?? process.env.HUNGRY_AGENTS_LEASE_ID ?? null,
      opts.root_lease_id ?? null,
    );
    const parentForUnread = ctx.actor_lease_id ?? ctx.root_lease_id;
    const stream = buildMailboxStatusReport({
      store,
      paths,
      mailbox,
      root_lease_id: ctx.root_lease_id,
      parent_lease_id_for_unread: parentForUnread,
    });
    return { scope: "root" as const, ...stream };
  } finally {
    mailbox.close();
  }
}

export function runMailboxTail(
  store: FsStateStore,
  paths: HungryPaths,
  opts: { child_lease_id: string; lines?: number; root_lease_id?: string },
): { source: "tail_log" | "unavailable"; path: string | null; text: string } {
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

  const mailbox = openMailbox(paths);
  let path: string | null;
  try {
    const spawn = mailbox.getSpawnByChild(opts.child_lease_id);
    path =
      spawn?.tail_log_path ??
      tailLogPath(paths, root, opts.child_lease_id);
  } finally {
    mailbox.close();
  }

  if (!existsSync(path)) {
    return {
      source: "unavailable",
      path,
      text:
        "No supervisor tail log for this child (fallback). " +
        "Tail is only populated when a terminal backend writes a supervisor ring log (e.g. internal add-on). Inspect children in your terminal UI otherwise.",
    };
  }

  const raw = readFileSync(path, "utf8");
  const maxLines = opts.lines ?? 80;
  const lines = raw.split("\n");
  const tail = lines.slice(-maxLines).join("\n");
  return { source: "tail_log", path, text: tail };
}

export function runMailboxVacuum(
  paths: HungryPaths,
  opts: {
    root_lease_id?: string;
    older_than_days?: number;
    compact?: boolean;
  },
): { messages: number; acks: number; cutoff_ms: number; compacted: boolean } {
  const days = opts.older_than_days ?? 90;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const mailbox = openMailbox(paths);
  try {
    const result = mailbox.vacuumOlderThan(cutoff, opts.root_lease_id);
    const shouldCompact = opts.compact !== false;
    if (shouldCompact && (result.messages > 0 || result.acks > 0)) {
      mailbox.compactStore();
    }
    return { ...result, cutoff_ms: cutoff, compacted: shouldCompact };
  } finally {
    mailbox.close();
  }
}