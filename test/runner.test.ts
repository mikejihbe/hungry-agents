import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureRunner } from "../src/launch/runner.js";
import { tempDir } from "./helpers.js";

test("shared settings run the session's build, else the installed one", () => {
  const tmp = tempDir();
  const build = (name: string) => {
    const dir = join(tmp, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "hook.mjs"), `process.stdout.write("${name} " + process.argv.slice(2).join(" "))`);
    return dir;
  };
  const [installed, other] = [build("installed"), build("other")];
  const data = join(tmp, "data");
  const run = (dist?: string) =>
    spawnSync(process.execPath, [ensureRunner(data, other).file, "hook", "--x"], {
      encoding: "utf8",
      env: dist ? { HUNGRY_AGENTS_DIST: dist } : {},
    }).stdout;

  ensureRunner(data, installed, { install: true });
  // Another build launching does not take over.
  assert.equal(ensureRunner(data, other).installed, installed);
  assert.equal(run(), "installed --x");
  assert.equal(run(other), "other --x");
  assert.equal(run(join(tmp, "gone")), "installed --x");

  rmSync(installed, { recursive: true });
  assert.equal(run(), "other --x");
});
