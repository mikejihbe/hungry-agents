import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, type Stats, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * How long to try again. A read and a rename that both take this long still end
 * before `LOCK_STALE_MS`, and before a harness kills the hook they run in.
 */
const HELD_RETRY_MS = 1_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

const codeOf = (err: unknown): string => String((err as NodeJS.ErrnoException).code);

export const pause = (): void => void Atomics.wait(sleeper, 0, 0, 2);

/** Tries again while Windows refuses because another process has the file open, which is brief. */
export function whileHeld<T>(action: () => T, until = Date.now() + HELD_RETRY_MS): T {
  for (;; pause()) {
    try {
      return action();
    } catch (err) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(codeOf(err)) || Date.now() > until) throw err;
    }
  }
}

export const replaceFile = (from: string, to: string): void => whileHeld(() => renameSync(from, to));

/** Deletes a lock or a temporary file. Older versions made a folder of a lock. */
export const removeFile = (path: string): void => whileHeld(() => rmSync(path, { recursive: true, force: true }));

/** Whether replacing `path` would break a link the user made: a symlink to no file yet, or another name of this one. */
function isLinked(path: string, old: Stats | undefined): boolean {
  if (old) return old.nlink > 1;
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** Puts the text beside `file`, then in its place. False when the folder takes no new files. */
function replaceWith(file: string, text: string, mode: number | undefined): boolean {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  let staged = false;
  try {
    writeFileSync(tmp, text, { mode });
    staged = true;
    // The process's umask may have taken some of it away.
    if (mode !== undefined && process.platform !== "win32") chmodSync(tmp, mode);
    replaceFile(tmp, file);
    return true;
  } catch (err) {
    try {
      removeFile(tmp);
    } catch {
      // It stays, which must not hide how the write ended.
    }
    if (!staged && ["EACCES", "EPERM", "EROFS"].includes(codeOf(err))) return false;
    throw err;
  }
}

/**
 * Replaces a file in one step, so that no reader sees half of it. It keeps its mode unless given one.
 * A file that cannot be replaced, or not without breaking a link, is written in place.
 */
export function writeFileAtomic(path: string, text: string, options: { mode?: number } = {}): void {
  const old = statSync(path, { throwIfNoEntry: false });
  // Renaming onto a symlink would replace the link, not the file the user keeps behind it.
  const file = old ? realpathSync(path) : path;
  const mode = options.mode ?? old?.mode;
  mkdirSync(dirname(file), { recursive: true });
  if (isLinked(path, old) || !replaceWith(file, text, mode)) whileHeld(() => writeFileSync(file, text, { mode }));
}
