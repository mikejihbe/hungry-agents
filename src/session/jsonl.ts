import { closeSync, openSync, readSync, statSync } from "node:fs";

/** One object per line; anything that is not a JSON object is skipped. */
export function parseJsonLines(text: string): Record<string, unknown>[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim().startsWith("{")) return [];
    try {
      return [JSON.parse(line) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

/** The rows at the end of a transcript, which can be too large to read whole in a hook. */
export function readJsonLinesTail(path: string, tailBytes: number): Record<string, unknown>[] {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return [];
  }
  try {
    const { size } = statSync(path);
    const tail = Buffer.alloc(Math.min(size, tailBytes));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    return parseJsonLines(tail.toString("utf8"));
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}
