import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildSessionTree,
  formatSessionTree,
} from "../src/orchestration/session-list.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";

test("sessions list by title, hide finished ones and accept id prefixes", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-sessions-"));
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  });
  const project = join(paths.dataDir, "profiles", "claude__test", "projects", "p");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, "s-1.jsonl"),
    '{"type":"ai-title","aiTitle":"Generated"}\n{"type":"custom-title","customTitle":"My thread"}\n',
  );
  const store = new FsStateStore(paths);
  const lease = () =>
    store.createLease({
      parent_lease_id: null,
      account_id: "claude:test",
      cli: "claude",
      tier: "low",
      model_id: null,
      pid: process.pid,
      worktree_path: tmp,
      grace_remaining: 1,
    });
  const live = lease();
  store.updateLease(live.lease_id, (l) => {
    l.harness_session_id = "s-1";
  });
  const finished = lease();
  store.updateLease(finished.lease_id, (l) => {
    l.state = "EXITED";
  });

  const tree = buildSessionTree(store, paths, {});
  const text = formatSessionTree(tree);
  assert.match(text, /● \w{8} {2}RUNNING {3}claude:test {7}My thread/);
  assert.ok(!text.includes("\x1b["));
  assert.ok(formatSessionTree(tree, { color: true }).includes("\x1b["));
  // No terminal backend at all.
  const bare = buildSessionTree(store, paths, {
    HUNGRY_AGENTS_REX_BIN: join(tmp, "no-rex"),
  });
  assert.match(formatSessionTree(bare), /My thread/);
  assert.match(text, /1 finished hidden/);
  assert.ok(!text.includes(finished.lease_id.slice(0, 8)));
  assert.ok(formatSessionTree(tree, { showDone: true }).includes("DONE"));

  assert.equal(store.expandLeaseId(live.lease_id.slice(0, 8)), live.lease_id);
  assert.equal(store.expandLeaseId("nope"), "nope");
});
