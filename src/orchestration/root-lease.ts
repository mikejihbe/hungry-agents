import { FsStateStore } from "../state/fs-store.js";
import { LeaseRecord } from "../types.js";

export function resolveRootLeaseId(
  store: FsStateStore,
  leaseId: string,
): string | null {
  let current = store.getLease(leaseId);
  if (!current) return null;
  const visited = new Set<string>();
  while (current.parent_lease_id) {
    if (visited.has(current.lease_id)) return null;
    visited.add(current.lease_id);
    const parent = store.getLease(current.parent_lease_id);
    if (!parent) return current.lease_id;
    current = parent;
  }
  return current.lease_id;
}

export function listDescendantLeases(
  store: FsStateStore,
  rootLeaseId: string,
): LeaseRecord[] {
  const all = store.listAllLeases();
  const byParent = new Map<string, LeaseRecord[]>();
  for (const lease of all) {
    if (!lease.parent_lease_id) continue;
    const bucket = byParent.get(lease.parent_lease_id) ?? [];
    bucket.push(lease);
    byParent.set(lease.parent_lease_id, bucket);
  }

  const out: LeaseRecord[] = [];
  const queue = [rootLeaseId];
  const seen = new Set<string>([rootLeaseId]);
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const child of byParent.get(id) ?? []) {
      if (seen.has(child.lease_id)) continue;
      seen.add(child.lease_id);
      out.push(child);
      queue.push(child.lease_id);
    }
  }
  return out;
}

export function leasesOnPath(
  store: FsStateStore,
  fromLeaseId: string,
  toLeaseId: string,
): boolean {
  if (fromLeaseId === toLeaseId) return true;
  const rootFrom = resolveRootLeaseId(store, fromLeaseId);
  const rootTo = resolveRootLeaseId(store, toLeaseId);
  if (!rootFrom || !rootTo || rootFrom !== rootTo) return false;

  const walkParent = (id: string, target: string): boolean => {
    let current = store.getLease(id);
    const guard = new Set<string>();
    while (current) {
      if (current.lease_id === target) return true;
      if (guard.has(current.lease_id)) return false;
      guard.add(current.lease_id);
      if (!current.parent_lease_id) return false;
      current = store.getLease(current.parent_lease_id);
    }
    return false;
  };

  return walkParent(fromLeaseId, toLeaseId) || walkParent(toLeaseId, fromLeaseId);
}