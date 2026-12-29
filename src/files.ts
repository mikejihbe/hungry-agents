import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Replaces a file in one step, so that no reader sees half of it. */
export function writeFileAtomic(path: string, text: string, { mode }: { mode?: number } = {}): void {
  // Renaming onto a symlink would replace the link, not the file the user keeps behind it.
  const file = existsSync(path) ? realpathSync(path) : path;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  if (mode !== undefined && process.platform !== "win32") chmodSync(file, mode);
}
