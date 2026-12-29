import assert from "node:assert/strict";
import { test } from "node:test";
import { runSmoke } from "../src/smoke/runner.js";
import type { SmokeRunOptions } from "../src/smoke/types.js";
import { smokeParent, withEnv } from "./helpers.js";

/** Stays up after it has answered, as an interactive CLI does. */
const LINGERING_AGY = `#!${process.execPath}
const prompt = process.argv.join(" ");
if (prompt.includes("SMOKED-MODEL")) console.log("SMOKED-MODEL");
else if (prompt.includes("--version")) console.log("agy 9");
else {
  console.log("SMOKED-agy");
  setTimeout(() => {}, 60_000);
}
`;

async function liveChildren(options: SmokeRunOptions): Promise<number> {
  const s = smokeParent(LINGERING_AGY);
  const { parentLeaseId, vars } = s;
  await withEnv(vars, () =>
    runSmoke(s.paths, {
      harnesses: ["agy"],
      backends: ["hooks_only"],
      parentLeaseId,
      liveSpawn: true,
      validateSpawn: true,
      spawnPollMs: 50,
      spawnTimeoutMs: 1_000,
      ...options,
    }),
  );
  const children = s.store.listAllLeases().filter((l) => l.parent_lease_id === parentLeaseId);
  assert.ok(children.length > 0, "the smoke started no child");
  const live = children.filter((l) => l.state !== "EXITED");
  for (const child of live) process.kill(child.pid, "SIGKILL");
  return live.length;
}

test("the smoke closes the children it has checked", async () => {
  assert.equal(await liveChildren({}), 0);
});

test("--keep-failed leaves the children of a failed check running", async () => {
  assert.ok((await liveChildren({ keepFailed: true })) > 0);
});
