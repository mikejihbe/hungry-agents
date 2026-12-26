import type { FsStateStore } from "../state/fs-store.js";
import type { LeaseRecord } from "../types.js";

/** The lease and its ancestors, nearest first; empty if it is unknown or its parents form a loop. */
export function lineage(store: FsStateStore, leaseId: string): LeaseRecord[] {
  const chain: LeaseRecord[] = [];
  let current = store.getLease(leaseId);
  while (current) {
    if (chain.some((l) => l.lease_id === current!.lease_id)) return [];
    chain.push(current);
    current = current.parent_lease_id ? store.getLease(current.parent_lease_id) : null;
  }
  return chain;
}

export function resolveRootLeaseId(store: FsStateStore, leaseId: string): string | null {
  return lineage(store, leaseId).at(-1)?.lease_id ?? null;
}

/** Every session under this one, nearest first. */
export function listDescendantLeases(store: FsStateStore, rootLeaseId: string): LeaseRecord[] {
  const byParent = Map.groupBy(store.listAllLeases(), (lease) => lease.parent_lease_id);
  const found = new Map<string, LeaseRecord>();
  const queue = [rootLeaseId];
  for (const id of queue) {
    for (const child of byParent.get(id) ?? []) {
      if (child.lease_id === rootLeaseId || found.has(child.lease_id)) continue;
      found.set(child.lease_id, child);
      queue.push(child.lease_id);
    }
  }
  return [...found.values()];
}

/** True when one lease is the other's ancestor, or they are the same. */
export function leasesOnPath(store: FsStateStore, a: string, b: string): boolean {
  const isAncestor = (id: string, of: string) => lineage(store, of).some((l) => l.lease_id === id);
  return a === b || isAncestor(a, b) || isAncestor(b, a);
}
