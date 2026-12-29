import { closeSync, openSync, renameSync, rmSync, statSync } from "node:fs";

/** A lock is held for one read and one rename, so one this old was left by a process that died. */
const LOCK_STALE_MS = 5_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Waits a moment for whoever holds `lock`, or clears it if they are gone. */
function awaitLock(lock: string): void {
  const takenAt = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
  if (takenAt !== undefined && Date.now() - takenAt > LOCK_STALE_MS) rmSync(lock, { force: true });
  else Atomics.wait(sleeper, 0, 0, 2);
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

/** Puts `from` in place of `to`. Windows refuses while anyone has `to` open, which readers do briefly. */
export function replaceFile(from: string, to: string): void {
  for (const deadline = Date.now() + LOCK_STALE_MS; ; Atomics.wait(sleeper, 0, 0, 2)) {
    try {
      return renameSync(from, to);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if ((code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || Date.now() > deadline) throw err;
    }
  }
}
