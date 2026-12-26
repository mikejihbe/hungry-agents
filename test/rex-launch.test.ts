import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeRexEnvFile } from "../src/orchestration/terminal-backends/rex-cli.js";
import { resolveHungryPaths } from "../src/paths.js";
import { resolveDistBundlePaths } from "../src/shims/harness-artifacts.js";

test("rex-launch gives the command our environment and deletes the file", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-rex-launch-"));
  try {
    const paths = resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: join(tmp, "state") });
    const file = writeRexEnvFile(paths, {
      ANTHROPIC_API_KEY: "a b\n'c'",
      UNRELATED: "no",
    });
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    const run = spawnSync(
      process.execPath,
      [
        resolveDistBundlePaths().rexLaunchMjs,
        file,
        process.execPath,
        "-e",
        "process.stdout.write(JSON.stringify([process.env.ANTHROPIC_API_KEY, process.env.UNRELATED ?? null])); process.exit(3)",
      ],
      { encoding: "utf8", env: {} },
    );
    assert.deepEqual(JSON.parse(run.stdout), ["a b\n'c'", null]);
    assert.equal(run.status, 3);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
