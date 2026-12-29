/**
 * Points this clone at `.githooks`, unless it already has hooks of its own.
 * `npm install` runs it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";

function git(...args) {
  const { status, stdout } = spawnSync("git", args, { encoding: "utf8" });
  return status === 0 ? stdout.trim() : "";
}

function hasOwnHooks() {
  if (git("config", "core.hooksPath")) return true;
  const dir = git("rev-parse", "--git-path", "hooks");
  return existsSync(dir) && readdirSync(dir).some((name) => !name.endsWith(".sample"));
}

// No `.git` means this is not a clone, such as a downloaded archive.
if (existsSync(".git") && !hasOwnHooks()) git("config", "core.hooksPath", ".githooks");
