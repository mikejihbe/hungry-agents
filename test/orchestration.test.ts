import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveHungryPaths } from "../src/paths.js";
import { agentsDbPath, openAgentsStore } from "../src/orchestration/db.js";
import {
  listDescendantLeases,
  resolveRootLeaseId,
} from "../src/orchestration/root-lease.js";
import {
  evaluateChildSuspicion,
  buildAgentsStatusReport,
} from "../src/orchestration/status.js";
import {
  drainAgentsForHook,
  agentsContextBlock,
} from "../src/orchestration/hook-drain.js";
import {
  DEFAULT_TERMINAL_BACKEND_ID,
  listTerminalBackends,
} from "../src/orchestration/terminal-backends/registry.js";
import {
  clearSupervisorPid,
  isSupervisorAlive,
  writeSupervisorPid,
} from "../src/orchestration/supervisor.js";
import { FsStateStore } from "../src/state/fs-store.js";
import { LeaseRecord } from "../src/types.js";

function makePaths(tmp: string) {
  return resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
}

function writeLease(paths: ReturnType<typeof makePaths>, lease: LeaseRecord): void {
  mkdirSync(paths.leasesDir, { recursive: true });
  writeFileSync(
    join(paths.leasesDir, `${lease.lease_id}.json`),
    JSON.stringify(lease) + "\n",
  );
}

test("agents store insert, unread, ack, vacuum", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-orch-"));
  const paths = makePaths(tmp);
  const root = "root-aaa";
  const db = openAgentsStore(paths);
  try {
    const msg = db.insertMessage({
      root_lease_id: root,
      from_lease_id: "parent",
      to_lease_id: "child",
      kind: "context",
      deliver: "hook",
      body: "hello",
    });
    assert.equal(db.countUnread("child"), 1);
    db.markHookPresented([msg.id]);
    assert.equal(db.countUnread("child"), 0);

    const old = db.insertMessage({
      root_lease_id: root,
      from_lease_id: "parent",
      to_lease_id: "child",
      kind: "status",
      deliver: "hook",
      body: "old",
      created_at_ms: Date.now() - 100 * 24 * 3600 * 1000,
    });
    assert.ok(old.id);
    const v = db.vacuumOlderThan(Date.now() - 90 * 24 * 3600 * 1000);
    assert.equal(v.messages, 1);
    db.compactStore();
  } finally {
    db.close();
  }
  assert.equal(agentsDbPath(paths), join(paths.orchestrationDir, "agents.sqlite"));
});

test("agents.sqlite holds multiple root streams", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-orch-multi-"));
  const paths = makePaths(tmp);
  const db = openAgentsStore(paths);
  try {
    db.insertMessage({
      root_lease_id: "root-one",
      from_lease_id: "p1",
      to_lease_id: "c1",
      kind: "context",
      deliver: "hook",
      body: "a",
    });
    db.insertMessage({
      root_lease_id: "root-two",
      from_lease_id: "p2",
      to_lease_id: "c2",
      kind: "context",
      deliver: "hook",
      body: "b",
    });
    const roots = db.listRootLeaseIds();
    assert.deepEqual(roots.sort(), ["root-one", "root-two"]);
  } finally {
    db.close();
  }
});

test("root lease resolution and descendants", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-orch-"));
  const paths = makePaths(tmp);
  const now = Date.now();
  const base = (id: string, parent: string | null): LeaseRecord => ({
    lease_id: id,
    parent_lease_id: parent,
    account_id: "claude:work",
    billed_message_ids: [],
    cli: "claude",
    tier: "medium",
    model_id: null,
    pid: process.pid,
    host: "local",
    worktree_path: tmp,
    state: "ACTIVE",
    grace_remaining: 3,
    started_at_ms: now,
    heartbeat_at_ms: now,
    ended_at_ms: null,
    exit_code: null,
    estimated_cached_tokens: 0,
    handoff_path: null,
    handoff_claimed_by: null,
    turns: [],
  });
  writeLease(paths, base("root", null));
  writeLease(paths, base("child", "root"));
  writeLease(paths, base("grand", "child"));
  const store = new FsStateStore(paths);
  assert.equal(resolveRootLeaseId(store, "grand"), "root");
  const descendants = listDescendantLeases(store, "root");
  assert.equal(descendants.length, 2);
});

test("suspicion signals and status report", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-orch-"));
  const paths = makePaths(tmp);
  const now = Date.now();
  const store = new FsStateStore(paths);
  const parent = store.createLease({
    lease_id: "parent-le",
    account_id: "claude:work",
    cli: "claude",
    tier: "medium",
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 3,
    now_ms: now,
  });
  const child = store.createLease({
    lease_id: "child-le",
    parent_lease_id: parent.lease_id,
    account_id: "claude:personal",
    cli: "claude",
    tier: "low",
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 3,
    now_ms: now,
  });
  store.updateLease(child.lease_id, (l) => {
    l.heartbeat_at_ms = now - 20 * 60 * 1000;
  });
  const childLease = store.getLease(child.lease_id)!;
  const stale = evaluateChildSuspicion({
    lease: childLease,
    process_alive: true,
    has_result: false,
    last_heartbeat_ms: childLease.heartbeat_at_ms,
    last_ipc_out_ms: null,
    activity_state: null,
    activity_at_ms: null,
    now_ms: now,
  });
  assert.equal(stale.suspicion, "heartbeat_stale");

  const agents = openAgentsStore(paths);
  try {
    const report = buildAgentsStatusReport({
      store,
      paths,
      agents,
      root_lease_id: parent.lease_id,
      parent_lease_id_for_unread: parent.lease_id,
      now_ms: now,
    });
    assert.equal(report.children.length, 1);
    assert.equal(report.children[0]!.suspicion, "heartbeat_stale");
  } finally {
    agents.close();
  }
});

test("hook drain presents mail once", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-orch-hook-"));
  const paths = makePaths(tmp);
  const store = new FsStateStore(paths);
  const parent = store.createLease({
    lease_id: "p1",
    account_id: "claude:work",
    cli: "claude",
    tier: "high",
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 3,
  });
  const child = store.createLease({
    lease_id: "c1",
    parent_lease_id: parent.lease_id,
    account_id: "claude:personal",
    cli: "claude",
    tier: "medium",
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 3,
  });
  const agents = openAgentsStore(paths);
  try {
    agents.insertMessage({
      root_lease_id: parent.lease_id,
      from_lease_id: parent.lease_id,
      to_lease_id: child.lease_id,
      kind: "context",
      deliver: "hook",
      body: "finish the tests",
    });
  } finally {
    agents.close();
  }

  process.env.HUNGRY_AGENTS_AGENTS_DB = agentsDbPath(paths);
  process.env.HUNGRY_AGENTS_ROOT_LEASE_ID = parent.lease_id;
  const first = drainAgentsForHook({
    leaseId: child.lease_id,
    event: "PreToolUse",
    store,
    paths,
  });
  assert.ok(first?.includes("finish the tests"));
  const second = drainAgentsForHook({
    leaseId: child.lease_id,
    event: "PreToolUse",
    store,
    paths,
  });
  assert.equal(second, undefined);
});

test("supervisor pid lifecycle", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-super-"));
  const paths = makePaths(tmp);
  const root = "root-super";
  assert.equal(isSupervisorAlive(paths, root), false);
  writeSupervisorPid(paths, root, process.pid);
  assert.equal(isSupervisorAlive(paths, root), true);
  clearSupervisorPid(paths, root);
  assert.equal(isSupervisorAlive(paths, root), false);
});

test("hooks_only is default terminal backend", () => {
  assert.equal(DEFAULT_TERMINAL_BACKEND_ID, "hooks_only");
  const tmp = mkdtempSync(join(tmpdir(), "ha-orch-be-"));
  const paths = makePaths(tmp);
  const prevRexBin = process.env.HUNGRY_AGENTS_REX_BIN;
  process.env.HUNGRY_AGENTS_REX_BIN = "/nonexistent/rex-binary-for-test";
  try {
    const list = listTerminalBackends(paths);
    const hooks = list.find((b) => b.id === "hooks_only");
    const rex = list.find((b) => b.id === "rex");
    assert.ok(hooks?.available);
    assert.equal(rex?.available, false);
  } finally {
    if (prevRexBin === undefined) delete process.env.HUNGRY_AGENTS_REX_BIN;
    else process.env.HUNGRY_AGENTS_REX_BIN = prevRexBin;
  }
});

test("agentsContextBlock formats overseer prefix", () => {
  const block = agentsContextBlock([
    {
      id: "1",
      root_lease_id: "r",
      from_lease_id: "parent-uuid",
      to_lease_id: "child",
      kind: "status",
      deliver: "hook",
      body: "done",
      metadata_json: null,
      created_at_ms: 0,
    },
  ]);
  assert.match(block, /overseer/);
  assert.match(block, /done/);
});