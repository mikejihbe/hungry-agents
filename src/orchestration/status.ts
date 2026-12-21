import { existsSync } from "node:fs";
import { HungryPaths } from "../paths.js";
import { FsStateStore, isProcessAlive } from "../state/fs-store.js";
import { LeaseRecord } from "../types.js";
import { MailboxStore, mailboxDbPath, tailLogPath } from "./db.js";
import { listDescendantLeases, resolveRootLeaseId } from "./root-lease.js";
import { ChildSessionStatus, SuspicionLevel } from "./types.js";

export interface StatusThresholds {
  heartbeat_stale_ms: number;
  ipc_stale_ms: number;
  psp_idle_stuck_ms: number;
}

export const DEFAULT_STATUS_THRESHOLDS: StatusThresholds = {
  heartbeat_stale_ms: 15 * 60 * 1000,
  ipc_stale_ms: 30 * 60 * 1000,
  psp_idle_stuck_ms: 10 * 60 * 1000,
};

export function evaluateChildSuspicion(input: {
  lease: LeaseRecord;
  process_alive: boolean;
  has_result: boolean;
  last_heartbeat_ms: number;
  last_ipc_out_ms: number | null;
  activity_state: string | null;
  activity_at_ms: number | null;
  now_ms: number;
  thresholds?: StatusThresholds;
}): { suspicion: SuspicionLevel; detail: string } {
  const t = input.thresholds ?? DEFAULT_STATUS_THRESHOLDS;

  if (!input.process_alive && !input.lease.ended_at_ms && !input.has_result) {
    return {
      suspicion: "zombie",
      detail: "Child PID is not running and no result message was recorded.",
    };
  }

  if (input.lease.ended_at_ms && !input.has_result) {
    return {
      suspicion: "awaiting_result",
      detail: "Lease ended but child never posted a result message.",
    };
  }

  if (
    input.process_alive &&
    input.now_ms - input.last_heartbeat_ms > t.heartbeat_stale_ms
  ) {
    return {
      suspicion: "heartbeat_stale",
      detail: `No hook heartbeat for ${Math.round((input.now_ms - input.last_heartbeat_ms) / 60000)}m (lease still alive).`,
    };
  }

  const activity = input.activity_state?.toLowerCase() ?? null;
  if (
    activity &&
    (activity === "idle" || activity.startsWith("blocked")) &&
    input.activity_at_ms &&
    input.process_alive &&
    !input.has_result &&
    input.now_ms - input.activity_at_ms > t.psp_idle_stuck_ms
  ) {
    return {
      suspicion: "idle_maybe_stuck",
      detail: `Terminal activity reports ${activity} for ${Math.round((input.now_ms - input.activity_at_ms) / 60000)}m while work may still be open.`,
    };
  }

  if (
    input.last_ipc_out_ms &&
    input.process_alive &&
    !input.has_result &&
    input.now_ms - input.last_ipc_out_ms > t.ipc_stale_ms
  ) {
    return {
      suspicion: "ipc_stale",
      detail: `No child IPC for ${Math.round((input.now_ms - input.last_ipc_out_ms) / 60000)}m.`,
    };
  }

  return { suspicion: "ok", detail: "No suspicion signals tripped." };
}

export function buildChildStatus(input: {
  lease: LeaseRecord;
  parent_lease_id: string | null;
  mailbox: MailboxStore;
  paths: HungryPaths;
  root_lease_id: string;
  parent_lease_id_for_unread: string;
  now_ms?: number;
  thresholds?: StatusThresholds;
}): ChildSessionStatus {
  const now = input.now_ms ?? Date.now();
  const spawn = input.mailbox.getSpawnByChild(input.lease.lease_id);
  const alive = isProcessAlive(input.lease.pid);
  const has_result = input.mailbox.hasResultForChild(input.lease.lease_id);
  const last_ipc_out = input.mailbox.lastMessageAtMs(
    input.lease.lease_id,
    "from",
  );
  const last_ipc_in = input.mailbox.lastMessageAtMs(
    input.lease.lease_id,
    "to",
  );

  const tailPath =
    spawn?.tail_log_path ??
    tailLogPath(input.paths, input.root_lease_id, input.lease.lease_id);
  const tail_available = existsSync(tailPath);

  const { suspicion, detail } = evaluateChildSuspicion({
    lease: input.lease,
    process_alive: alive,
    has_result,
    last_heartbeat_ms: input.lease.heartbeat_at_ms,
    last_ipc_out_ms: last_ipc_out,
    activity_state: spawn?.activity_state ?? null,
    activity_at_ms: spawn?.activity_at_ms ?? null,
    now_ms: now,
    thresholds: input.thresholds,
  });

  return {
    child_lease_id: input.lease.lease_id,
    parent_lease_id: input.parent_lease_id,
    spawn_id: spawn?.spawn_id ?? null,
    terminal_backend: spawn?.terminal_backend ?? null,
    account_id: input.lease.account_id,
    cli: input.lease.cli,
    tier: input.lease.tier,
    lease_state: input.lease.state,
    pid: input.lease.pid,
    process_alive: alive,
    last_heartbeat_ms: input.lease.heartbeat_at_ms,
    last_ipc_out_ms: last_ipc_out,
    last_ipc_in_ms: last_ipc_in,
    unread_to_child: input.mailbox.countUnread(input.lease.lease_id),
    unread_to_parent: input.mailbox.countUnread(
      input.parent_lease_id_for_unread,
    ),
    has_result,
    activity_state: spawn?.activity_state ?? null,
    activity_at_ms: spawn?.activity_at_ms ?? null,
    suspicion,
    suspicion_detail: detail,
    tail_available,
  };
}

export type MailboxStatusStream = {
  root_lease_id: string;
  children: ChildSessionStatus[];
};

export function buildMailboxStatusReport(input: {
  store: FsStateStore;
  paths: HungryPaths;
  mailbox: MailboxStore;
  root_lease_id: string;
  parent_lease_id_for_unread: string;
  now_ms?: number;
  thresholds?: StatusThresholds;
}): MailboxStatusStream {
  const descendants = listDescendantLeases(input.store, input.root_lease_id);
  const children = descendants.map((lease) =>
    buildChildStatus({
      lease,
      parent_lease_id: lease.parent_lease_id,
      mailbox: input.mailbox,
      paths: input.paths,
      root_lease_id: input.root_lease_id,
      parent_lease_id_for_unread: input.parent_lease_id_for_unread,
      now_ms: input.now_ms,
      thresholds: input.thresholds,
    }),
  );
  return { root_lease_id: input.root_lease_id, children };
}

export function buildGlobalMailboxStatusReport(input: {
  store: FsStateStore;
  paths: HungryPaths;
  mailbox: MailboxStore;
  now_ms?: number;
  thresholds?: StatusThresholds;
}): {
  scope: "global";
  mailbox_db: string;
  streams: MailboxStatusStream[];
} {
  const roots = input.mailbox.listRootLeaseIds();
  const streams = roots.map((root) =>
    buildMailboxStatusReport({
      store: input.store,
      paths: input.paths,
      mailbox: input.mailbox,
      root_lease_id: root,
      parent_lease_id_for_unread: root,
      now_ms: input.now_ms,
      thresholds: input.thresholds,
    }),
  );
  return {
    scope: "global",
    mailbox_db: mailboxDbPath(input.paths),
    streams,
  };
}

export function resolveMailboxContext(
  store: FsStateStore,
  actorLeaseId: string | null,
  explicitRoot: string | null,
): { root_lease_id: string; actor_lease_id: string | null } {
  if (explicitRoot) {
    const root = store.getLease(explicitRoot);
    if (!root) {
      throw new Error(`Root lease "${explicitRoot}" not found`);
    }
    return { root_lease_id: explicitRoot, actor_lease_id: actorLeaseId };
  }
  if (!actorLeaseId) {
    throw new Error(
      "Set HUNGRY_AGENTS_LEASE_ID, pass --root <lease-id>, or use mailbox status --all",
    );
  }
  const root = resolveRootLeaseId(store, actorLeaseId);
  if (!root) {
    throw new Error(`Lease "${actorLeaseId}" not found`);
  }
  return { root_lease_id: root, actor_lease_id: actorLeaseId };
}