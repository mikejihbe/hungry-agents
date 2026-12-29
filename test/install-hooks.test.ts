import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers.js";

const installer = resolve("scripts/install-hooks.mjs");

test("npm install points a clone at our hooks, and leaves hooks someone already has", () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(tempDir(), "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  const cases: [name: string, setUp: (dir: string) => void, expected: string][] = [
    ["a fresh clone", () => {}, ".githooks"],
    ["its own hooksPath", (dir) => spawnSync("git", ["config", "core.hooksPath", "mine"], { cwd: dir, env }), "mine"],
    ["its own hook file", (dir) => writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\n"), ""],
  ];
  for (const [name, setUp, expected] of cases) {
    const dir = tempDir();
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8" }).stdout.trim();
    git("init", "-q");
    setUp(dir);
    assert.equal(spawnSync(process.execPath, [installer], { cwd: dir, env }).status, 0, name);
    assert.equal(git("config", "core.hooksPath"), expected, name);
  }
});
