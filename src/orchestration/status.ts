import { existsSync } from "node:fs";
import type { HungryPaths } from "../paths.js";
import type { FsStateStore } from "../state/fs-store.js";
import { livePid } from "../state/processes.js";
import type { LeaseRecord } from "../types.js";
import { type AgentsStore, agentsDbPath, tailLogPath } from "./db.js";
import { listDescendantLeases, resolveRootLeaseId } from "./root-lease.js";
import type { ChildSessionStatus, SuspicionLevel } from "./types.js";

const MINUTE_MS = 60_000;
const HEARTBEAT_STALE_MS = 15 * MINUTE_MS;
const IPC_STALE_MS = 30 * MINUTE_MS;
const IDLE_STUCK_MS = 10 * MINUTE_MS;

/** The first sign that a child needs looking at. */
function assessChild(
  child: Omit<ChildSessionStatus, "suspicion" | "suspicion_detail">,
  ended: boolean,
): [SuspicionLevel, string] {
  const now = Date.now();
  const minutesSince = (ms: number) => Math.round((now - ms) / MINUTE_MS);
  if (!child.process_alive && !ended && !child.has_result) {
    return ["zombie", "Child PID is not running and no result message was recorded."];
  }
  if (ended && !child.has_result) {
    return ["awaiting_result", "Lease ended but child never posted a result message."];
  }
  if (child.process_alive && now - child.last_heartbeat_ms > HEARTBEAT_STALE_MS) {
    const quiet = minutesSince(child.last_heartbeat_ms);
    return ["heartbeat_stale", `No hook heartbeat for ${quiet}m (lease still alive).`];
  }
  if (child.process_alive && !child.has_result) {
    const activity = child.activity_state?.toLowerCase() ?? "";
    const activeAt = child.activity_at_ms;
    if ((activity === "idle" || activity.startsWith("blocked")) && activeAt && now - activeAt > IDLE_STUCK_MS) {
      return [
        "idle_maybe_stuck",
        `Terminal activity reports ${activity} for ${minutesSince(activeAt)}m while work may still be open.`,
      ];
    }
    const spokeAt = child.last_ipc_out_ms;
    if (spokeAt && now - spokeAt > IPC_STALE_MS) return ["ipc_stale", `No child IPC for ${minutesSince(spokeAt)}m.`];
  }
  return ["ok", "No suspicion signals tripped."];
}

export function buildChildStatus(input: {
  lease: LeaseRecord;
  agents: AgentsStore;
  paths: HungryPaths;
  root_lease_id: string;
  parent_lease_id_for_unread: string;
}): ChildSessionStatus {
  const { lease, agents } = input;
  const spawn = agents.getSpawnByChild(lease.lease_id);
  const tailPath = spawn?.tail_log_path ?? tailLogPath(input.paths, input.root_lease_id, lease.lease_id);
  const pid = livePid(lease);
  const child = {
    child_lease_id: lease.lease_id,
    parent_lease_id: lease.parent_lease_id,
    spawn_id: spawn?.spawn_id ?? null,
    terminal_backend: spawn?.terminal_backend ?? null,
    account_id: lease.account_id,
    cli: lease.cli,
    tier: lease.tier,
    lease_state: lease.state,
    pid: pid ?? lease.pid,
    process_alive: pid !== undefined,
    last_heartbeat_ms: lease.heartbeat_at_ms,
    last_ipc_out_ms: agents.lastMessageAtMs(lease.lease_id, "from"),
    last_ipc_in_ms: agents.lastMessageAtMs(lease.lease_id, "to"),
    unread_to_child: agents.countUnread(lease.lease_id),
    unread_to_parent: agents.countUnread(input.parent_lease_id_for_unread),
    has_result: agents.hasResultForChild(lease.lease_id),
    activity_state: spawn?.activity_state ?? null,
    activity_at_ms: spawn?.activity_at_ms ?? null,
  };
  const tail_available = existsSync(tailPath);
  const [suspicion, suspicion_detail] = assessChild({ ...child, tail_available }, Boolean(lease.ended_at_ms));
  return { ...child, suspicion, suspicion_detail, tail_available };
}

interface AgentsStatusStream {
  root_lease_id: string;
  children: ChildSessionStatus[];
}

export function buildAgentsStatusReport(input: {
  store: FsStateStore;
  paths: HungryPaths;
  agents: AgentsStore;
  root_lease_id: string;
  parent_lease_id_for_unread: string;
}): AgentsStatusStream {
  const { store, ...shared } = input;
  return {
    root_lease_id: input.root_lease_id,
    children: listDescendantLeases(store, input.root_lease_id).map((lease) => buildChildStatus({ lease, ...shared })),
  };
}

export function buildGlobalAgentsStatusReport(input: {
  store: FsStateStore;
  paths: HungryPaths;
  agents: AgentsStore;
}): { scope: "global"; agents_db: string; streams: AgentsStatusStream[] } {
  return {
    scope: "global",
    agents_db: agentsDbPath(input.paths),
    streams: input.agents
      .listRootLeaseIds()
      .map((root) => buildAgentsStatusReport({ ...input, root_lease_id: root, parent_lease_id_for_unread: root })),
  };
}

export function resolveAgentsContext(
  store: FsStateStore,
  actorLeaseId: string | null,
  explicitRoot: string | null,
): { root_lease_id: string; actor_lease_id: string | null } {
  if (explicitRoot && !store.getLease(explicitRoot)) throw new Error(`Root lease "${explicitRoot}" not found`);
  if (!explicitRoot && !actorLeaseId) {
    throw new Error("Set HUNGRY_AGENTS_LEASE_ID, pass --root <lease-id>, or use agents status --all");
  }
  const root = explicitRoot ?? resolveRootLeaseId(store, actorLeaseId!);
  if (!root) throw new Error(`Lease "${actorLeaseId}" not found`);
  return { root_lease_id: root, actor_lease_id: actorLeaseId };
}
