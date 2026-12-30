import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pause, removeFile, whileHeld } from "../files.js";

/** A lock is held for one read and one rename, so one this old was left by a process that died. */
const LOCK_STALE_MS = 3_000;
/** Long enough to outlast a dead process's lock, and short enough for a hook to answer before it is killed. */
const LOCK_WAIT_MS = 3_500;

/** What the lock says while we hold it, or null when another process does. */
function take(lock: string): string | null {
  try {
    // Windows also refuses while the last holder's file is still being deleted.
    const file = whileHeld(() => openSync(lock, "wx"));
    const token = randomUUID();
    try {
      writeSync(file, token);
    } finally {
      closeSync(file);
    }
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return null;
  }
}

/** Gives the lock back, unless we held it for so long that another process has it now. */
function release(lock: string, token: string): void {
  try {
    if (whileHeld(() => readFileSync(lock, "utf8")) === token) removeFile(lock);
  } catch {
    // The next process that wants it clears it. That must not hide how the work itself ended.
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
    if (isStale(lock, staleMs)) removeFile(lock);
  });
}

function stopAfter(deadline: number, lock: string): void {
  if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}. Try again in a moment`);
}

/** Runs `action` while no other process is in here for the same file. */
export function underLock<T>(path: string, action: () => T): T {
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  let token: string | null;
  for (const deadline = Date.now() + LOCK_WAIT_MS; !(token = take(lock)); pause()) {
    stopAfter(deadline, lock);
    clearStale(lock, LOCK_STALE_MS);
  }
  try {
    return action();
  } finally {
    release(lock, token);
  }
}

/** The same for work that waits on a server, which says how long it can take. */
export async function underSlowLock<T>(
  lock: string,
  { staleMs, waitMs }: { staleMs: number; waitMs: number },
  action: () => Promise<T>,
): Promise<T> {
  let token: string | null;
  for (const deadline = Date.now() + waitMs; !(token = take(lock)); await delay(100)) {
    stopAfter(deadline, lock);
    clearStale(lock, staleMs);
  }
  try {
    return await action();
  } finally {
    release(lock, token);
  }
}
