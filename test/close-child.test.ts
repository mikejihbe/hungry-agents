import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeChild } from "../src/orchestration/close.js";
import { openAgentsStore } from "../src/orchestration/db.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";

test("only an ancestor closes a child, and only after its result unless forced", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-close-"));
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  });
  const store = new FsStateStore(paths);
  const shim = join(tmp, "shim.mjs");
  writeFileSync(shim, "setInterval(() => {}, 1000);\n");
  const proc = spawn(process.execPath, [shim], { stdio: "ignore" });
  const lease = (parent: string | null, pid: number) =>
    store.createLease({
      parent_lease_id: parent,
      account_id: "claude:test",
      cli: "claude",
      tier: "low",
      model_id: null,
      pid,
      worktree_path: tmp,
      grace_remaining: 1,
    });
  const parent = lease(null, process.pid);
  const child = lease(parent.lease_id, proc.pid!);
  const close = (actor: string, target: string, force = false) =>
    closeChild(store, paths, {
      actor_lease_id: actor,
      child_lease_id: target,
      force,
    });

  try {
    await assert.rejects(close(child.lease_id, parent.lease_id, true), /not a child/);
    await assert.rejects(close(parent.lease_id, child.lease_id), /not posted a result/);

    const agents = openAgentsStore(paths);
    agents.insertMessage({
      root_lease_id: parent.lease_id,
      from_lease_id: child.lease_id,
      to_lease_id: parent.lease_id,
      kind: "result",
      deliver: "hook",
      body: "done",
    });
    agents.close();

    const res = await close(parent.lease_id, child.lease_id);
    assert.equal(res.ok, true);
    assert.equal(store.getLease(child.lease_id)?.state, "EXITED");
  } finally {
    proc.kill("SIGKILL");
  }
});
