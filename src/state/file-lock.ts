import { closeSync, openSync, rmSync, statSync } from "node:fs";

/** A lock is held for one read and one rename, so one this old was left by a process that died. */
const LOCK_STALE_MS = 5_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function isStale(lock: string): boolean {
  const takenAt = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
  return takenAt !== undefined && Date.now() - takenAt > LOCK_STALE_MS;
}

/** Waits a moment for whoever holds `lock`, or clears it if they are gone. */
function awaitLock(lock: string): void {
  if (!isStale(lock)) {
    Atomics.wait(sleeper, 0, 0, 2);
    return;
  }
  // One waiter at a time, looking again, so none removes the lock another has just taken.
  underLock(lock, () => {
    if (isStale(lock)) rmSync(lock, { force: true });
  });
}

/** Runs `action` while no other process is in here for the same file. */
export function underLock<T>(path: string, action: () => T): T {
  const lock = `${path}.lock`;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (err) {
      // Windows answers EPERM while the last holder's file is still being deleted.
      const { code } = err as NodeJS.ErrnoException;
      if (code !== "EEXIST" && code !== "EPERM") throw err;
      awaitLock(lock);
    }
  }
  try {
    return action();
  } finally {
    rmSync(lock, { force: true });
  }
}
