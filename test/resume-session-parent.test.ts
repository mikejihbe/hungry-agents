import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildShimLaunchEnv } from "../src/session/routed-launcher.js";
import { FsStateStore } from "../src/state/fs-store.js";
import { resolveHungryPaths } from "../src/paths.js";
import { resolveDistBundlePaths } from "../src/shims/harness-artifacts.js";

function makePaths(tmp: string) {
  return resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
}

test("buildShimLaunchEnv sets orchestration parent on child dispatch", () => {
  const bundles = resolveDistBundlePaths();
  const env = buildShimLaunchEnv({
    bundles,
    cli: "claude",
    accountId: "acct",
    tier: "medium",
    cliArgs: [],
    parentLeaseId: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(
    env.HUNGRY_AGENTS_PARENT_LEASE_ID,
    "11111111-1111-4111-8111-111111111111",
  );
  assert.equal(env.HUNGRY_AGENTS_RESUME_LEASE, undefined);
});

test("parent lease validation for resume-session-style dispatch", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-rsm-parent-"));
  const paths = makePaths(tmp);
  const store = new FsStateStore(paths);
  const parent = store.createLease({
    parent_lease_id: null,
    account_id: "a",
    cli: "claude",
    tier: "medium",
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 0,
  });
  assert.ok(store.getLease(parent.lease_id));
  assert.equal(store.getLease("missing"), null);
});