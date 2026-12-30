import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * How long to try again. A read and a rename that both take this long still end
 * before `LOCK_STALE_MS`, and before a harness kills the hook they run in.
 */
const HELD_RETRY_MS = 1_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export const pause = (): void => void Atomics.wait(sleeper, 0, 0, 2);

/** Tries again while Windows refuses because another process has the file open, which is brief. */
export function whileHeld<T>(action: () => T): T {
  for (const deadline = Date.now() + HELD_RETRY_MS; ; pause()) {
    try {
      return action();
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if ((code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || Date.now() > deadline) throw err;
    }
  }
}

export const replaceFile = (from: string, to: string): void => whileHeld(() => renameSync(from, to));

/** Clears up a lock or a temporary file. One that stays must not hide how the work itself ended. */
export function removeLeftover(path: string): void {
  try {
    // Older versions made a folder of a lock.
    whileHeld(() => rmSync(path, { recursive: true, force: true }));
  } catch {
    // An old lock is cleared by the next process that wants it.
  }
}

/** Replaces a file in one step, so that no reader sees half of it. It keeps its mode unless given one. */
export function writeFileAtomic(path: string, text: string, options: { mode?: number } = {}): void {
  // Renaming onto a symlink would replace the link, not the file the user keeps behind it.
  const file = existsSync(path) ? realpathSync(path) : path;
  const mode = options.mode ?? statSync(file, { throwIfNoEntry: false })?.mode;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
    replaceFile(tmp, file);
  } catch (err) {
    removeLeftover(tmp);
    throw err;
  }
  if (mode !== undefined && process.platform !== "win32") chmodSync(file, mode);
}
