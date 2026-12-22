import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  attachChildSession,
  resolveResumeParent,
} from "../src/orchestration/attach.js";
import { openAgentsStore } from "../src/orchestration/db.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";

test("a resumed session rejoins its parent and takes a tree title", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-attach-"));
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  });
  const store = new FsStateStore(paths);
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
    });
  const parent = lease(null);
  const old = lease(parent.lease_id);
  store.updateLease(old.lease_id, (l) => {
    l.harness_session_id = "session-1";
    l.state = "EXITED";
  });

  assert.equal(resolveResumeParent(store, "session-1", undefined, {}), parent.lease_id);
  assert.equal(resolveResumeParent(store, "unknown", undefined, {}), null);

  const fakeRex = join(process.cwd(), "test/fixtures/fake-rex.mjs");
  chmodSync(fakeRex, 0o755);
  const log = join(tmp, "rex.log");
  const child = lease(parent.lease_id);
  attachChildSession(store, paths, child, {
    ...process.env,
    HUNGRY_AGENTS_REX_BIN: fakeRex,
    FAKE_REX_LOG: log,
    REX_BLOCK: "block:mine",
    REX_SERVER: "fake",
    FAKE_REX_BLOCKS_JSON: JSON.stringify([
      { block_id: "block:mine", window_id: "window:mine" },
    ]),
  });

  assert.match(readFileSync(log, "utf8"), /"rename".*window:mine.*↳ #1 claude/);
  const agents = openAgentsStore(paths);
  try {
    const spawn = agents.getSpawnByChild(child.lease_id);
    assert.equal(spawn?.parent_lease_id, parent.lease_id);
    assert.match(spawn?.backend_handle_json ?? "", /"borrowed":true/);
  } finally {
    agents.close();
  }
});
