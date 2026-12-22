import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildChildIntrospectionBundle } from "../src/smoke/child-introspect.js";
import { agentsContextBlock } from "../src/orchestration/hook-drain.js";
import { openAgentsStore } from "../src/orchestration/db.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";
import { LeaseRecord } from "../src/types.js";

function makePaths(tmp: string) {
  return resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
}

test("getLatestResultForChild and introspection bundle mail preview", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-introspect-"));
  const paths = makePaths(tmp);
  const now = Date.now();
  const root = "root-leaf";
  const parent = "parent-lease";
  const child = "child-lease";

  const lease: LeaseRecord = {
    lease_id: child,
    parent_lease_id: parent,
    account_id: "claude:manual",
    billed_message_ids: [],
    cli: "claude",
    tier: "medium",
    model_id: null,
    pid: process.pid,
    host: "local",
    worktree_path: tmp,
    state: "EXITED",
    grace_remaining: 0,
    started_at_ms: now,
    heartbeat_at_ms: now,
    ended_at_ms: now,
    exit_code: 0,
    estimated_cached_tokens: 0,
    handoff_path: null,
    handoff_claimed_by: null,
    turns: [],
  };
  mkdirSync(paths.leasesDir, { recursive: true });
  writeFileSync(
    join(paths.leasesDir, `${child}.json`),
    JSON.stringify(lease) + "\n",
  );

  const store = new FsStateStore(paths);
  const agents = openAgentsStore(paths);
  try {
    agents.insertMessage({
      root_lease_id: root,
      from_lease_id: child,
      to_lease_id: parent,
      kind: "result",
      deliver: "hook",
      body: "SMOKED-claude",
      metadata_json: JSON.stringify({ outcome: "succeeded" }),
    });
    const latest = agents.getLatestResultForChild(child);
    assert.equal(latest?.body, "SMOKED-claude");

    const bundle = await buildChildIntrospectionBundle({
      paths,
      store,
      agents,
      harness: "claude",
      backend: "hooks_only",
      parentLeaseId: parent,
      rootLeaseId: root,
      childLeaseId: child,
      spawnId: "spawn-1",
      backendHandleJson: null,
      terminalCapture: { source: "test", text: "line\nSMOKED-claude\n" },
      probeQuota: false,
    });

    assert.equal(bundle.result_message?.body, "SMOKED-claude");
    assert.match(
      bundle.parent_mail_preview.hook_context_block,
      /unread message/,
    );
    assert.equal(
      bundle.parent_mail_preview.hook_context_block,
      agentsContextBlock(agents.listPendingForHook(parent)),
    );
    assert.ok(bundle.cli_hints.some((h) => h.includes("agents tail")));
  } finally {
    agents.close();
  }
});