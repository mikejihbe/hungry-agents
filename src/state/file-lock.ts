import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pause, removeLeftover, whileHeld } from "../files.js";

/** A lock is held for one read and one rename, so one this old was left by a process that died. */
const LOCK_STALE_MS = 3_000;
/** Long enough to outlast a dead process's lock, and short enough for a hook to answer before it is killed. */
const LOCK_WAIT_MS = 3_500;

/** False when another process holds the lock. */
function take(lock: string): boolean {
  try {
    // Windows also refuses while the last holder's file is still being deleted.
    whileHeld(() => closeSync(openSync(lock, "wx")));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  }
}

function isStale(lock: string, staleMs: number): boolean {
  const takenAt = whileHeld(() => statSync(lock, { throwIfNoEntry: false }))?.mtimeMs;
  return takenAt !== undefined && Date.now() - takenAt > staleMs;
}

/** Removes `lock` if whoever took it is gone. */
function clearStale(lock: string, staleMs: number): void {
  if (!isStale(lock, staleMs)) return;
  // One waiter at a time, looking again, so none removes the lock another has just taken.
  underLock(lock, () => {
    if (isStale(lock, staleMs)) removeLeftover(lock);
  });
}

function stopAfter(deadline: number, lock: string): void {
  if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}. Try again in a moment`);
}

/** Runs `action` while no other process is in here for the same file. */
export function underLock<T>(path: string, action: () => T): T {
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  for (const deadline = Date.now() + LOCK_WAIT_MS; !take(lock); pause()) {
    stopAfter(deadline, lock);
    clearStale(lock, LOCK_STALE_MS);
  }
  try {
    return action();
  } finally {
    removeLeftover(lock);
  }
}

/** The same for work that waits on a server, which says how long it can take. */
export async function underSlowLock<T>(
  lock: string,
  { staleMs, waitMs }: { staleMs: number; waitMs: number },
  action: () => Promise<T>,
): Promise<T> {
  for (const deadline = Date.now() + waitMs; !take(lock); await delay(100)) {
    stopAfter(deadline, lock);
    clearStale(lock, staleMs);
  }
  try {
    return await action();
  } finally {
    removeLeftover(lock);
  }
}
