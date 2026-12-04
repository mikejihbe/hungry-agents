import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

export function gitOutput(
  cwd: string,
  args: string[],
  timeoutMs: number = 3000,
): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export function gitConfigGet(cwd: string, key: string): string | null {
  // gitOutput already trims, so a successful empty result is "" (falsy).
  return gitOutput(cwd, ["config", "--get", key]) || null;
}

export function resolveGitCommonDir(cwd: string): string | null {
  const raw = gitOutput(cwd, ["rev-parse", "--git-common-dir"]);
  if (!raw) return null;
  try {
    return realpathSync(raw.startsWith("/") ? raw : `${cwd}/${raw}`);
  } catch {
    return raw;
  }
}
