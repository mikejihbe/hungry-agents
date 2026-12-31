import { randomUUID } from "node:crypto";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import type { LeaseRecord } from "../types.js";
import { withAgentsStore } from "./db.js";
import { lineage, resolveRootLeaseId } from "./root-lease.js";
import { DEFAULT_TERMINAL_BACKEND_ID, hostBackend } from "./terminal-backends/registry.js";

export const ATTACH_CHILD_ENV = "HUNGRY_AGENTS_ATTACH_CHILD";

/** The latest lease that ran this harness session, now or before it moved. */
export function leaseForSession(store: FsStateStore, sessionId: string): LeaseRecord | undefined {
  return store
    .listAllLeases()
    .filter((l) => l.harness_session_id === sessionId || l.earlier_session_ids?.includes(sessionId))
    .sort((a, b) => b.started_at_ms - a.started_at_ms)[0];
}

/**
 * Picks the parent a resumed session should hang under: the one asked for, the
 * one it had before if that is still running, or the session resuming it.
 */
export function resolveResumeParent(
  store: FsStateStore,
  sessionId: string,
  requested: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (requested) return requested;
  const previous = leaseForSession(store, sessionId);
  const fits = (id: string) => {
    const chain = lineage(store, id);
    // A session cannot go under itself or its own children.
    return chain[0] && chain[0].state !== "EXITED" && !chain.some((l) => l.lease_id === previous?.lease_id);
  };
  const ids = [previous?.parent_lease_id, env["HUNGRY_AGENTS_LEASE_ID"]];
  return ids.find((id) => id && fits(id)) ?? null;
}

/**
 * Registers a session started by hand as a child, and shows its window as one
 * where its terminal backend can. The window is the user's own, so closing the
 * child later leaves it open.
 */
export function attachChildSession(
  store: FsStateStore,
  paths: HungryPaths,
  lease: LeaseRecord,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const parentId = lease.parent_lease_id;
  if (!parentId) return;
  const root = resolveRootLeaseId(store, parentId) ?? parentId;
  const host = hostBackend(env);
  withAgentsStore(paths, (agents) => {
    // A reopened child keeps its number, and its old window is gone.
    const seq = agents.getSpawnByChild(lease.lease_id)?.spawn_seq ?? agents.nextSpawnSeq(root);
    const place = { store, rootLeaseId: root, parentLeaseId: parentId, chosen: lease, seq };
    const handle = host?.adopt?.(agents, place, env);
    agents.upsertSpawn({
      spawn_id: randomUUID(),
      root_lease_id: root,
      parent_lease_id: parentId,
      child_lease_id: lease.lease_id,
      spawn_seq: seq,
      terminal_backend: host && handle ? host.id : DEFAULT_TERMINAL_BACKEND_ID,
      backend_handle_json: handle ? JSON.stringify(handle) : null,
    });
  });
}
