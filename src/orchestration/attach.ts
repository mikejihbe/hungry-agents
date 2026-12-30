import { randomUUID } from "node:crypto";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import type { LeaseRecord } from "../types.js";
import { withAgentsStore } from "./db.js";
import { lineage, resolveRootLeaseId } from "./root-lease.js";
import { childWindowLabel, collectRexAnchorWindows } from "./spawn.js";
import {
  isInsideRexTerminal,
  listRexSessionBlocks,
} from "./terminal-backends/rex-cli.js";
import { placeRexWindow } from "./terminal-backends/rex.js";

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
 * Registers a session started by hand as a child, and in Rex retitles its
 * window and moves it beneath the parent. The window is the user's own, so
 * closing the child later leaves it open.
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
  const block = env["REX_BLOCK"]?.trim();
  const windowId =
    block && isInsideRexTerminal(env)
      ? listRexSessionBlocks(env).find((b) => b.block_id === block)?.window_id
      : undefined;
  withAgentsStore(paths, (agents) => {
    // A reopened child keeps its number, and its old window is gone.
    const seq = agents.getSpawnByChild(lease.lease_id)?.spawn_seq ?? agents.nextSpawnSeq(root);
    if (windowId) {
      placeRexWindow(env, {
        windowId,
        label: childWindowLabel(store, parentId, seq, lease),
        afterCandidates: collectRexAnchorWindows(agents, root, parentId),
      });
    }
    agents.upsertSpawn({
      spawn_id: randomUUID(),
      root_lease_id: root,
      parent_lease_id: parentId,
      child_lease_id: lease.lease_id,
      spawn_seq: seq,
      terminal_backend: windowId ? "rex" : "hooks_only",
      backend_handle_json: windowId
        ? JSON.stringify({ block_id: block, window_id: windowId, borrowed: true })
        : null,
    });
  });
}
