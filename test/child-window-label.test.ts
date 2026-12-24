import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { childWindowLabel } from "../src/orchestration/spawn.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";

test("custom labels keep the tree prefix at every depth", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-label-"));
  const store = new FsStateStore(
    resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: join(tmp, "state") }),
  );
  const lease = (parent: string | null) =>
    store.createLease({
      parent_lease_id: parent,
      account_id: "claude:test",
      cli: "claude",
      tier: "low",
      model_id: null,
      pid: process.pid,
      worktree_path: tmp,
      grace_remaining: 1,
    }).lease_id;
  const root = lease(null);
  const child = lease(root);
  const who = { cli: "claude", account_id: "claude:test" };

  assert.equal(childWindowLabel(store, root, 1, who), "↳ #1 claude (claude:test)");
  assert.equal(childWindowLabel(store, root, 2, who, "eng-1"), "↳ #2 eng-1");
  assert.equal(childWindowLabel(store, child, 3, who, "eng-2"), "\u2800\u2800↳ #3 eng-2");
});
