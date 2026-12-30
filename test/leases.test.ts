import { readHookReceipts, recordHookReceipt } from "../src/hooks/receipts.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { ensureFallbackHandoffOnExit, writeExplicitHandoff } from "../src/handoff/fallback.js";
import { closeChild } from "../src/orchestration/close.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { buildAgentsStatusReport } from "../src/orchestration/status.js";
import { heldAccounts, isRotationDue, leaveAccount } from "../src/session/rotation.js";
import type { LeaseRecord } from "../src/types.js";
import { HOUR, mail, type Sandbox, sandbox, withEnv, fakeProgram, tempDir } from "./helpers.js";

const fakeRex = fakeProgram(tempDir(), "rex", readFileSync(resolve("test/fixtures/fake-rex.mjs"), "utf8"));

const MINUTE = 60_000;

/** A process that stays until killed; close only signals one that runs our session process. */
function running(s: Sandbox, script: string) {
  writeFileSync(join(s.tmp, script), "setInterval(() => {}, 1000);\n");
  return spawn(process.execPath, [join(s.tmp, script)], { stdio: "ignore" });
}

test("ends the leases of dead sessions on this machine, and forgets old ones", () => {
  const s = sandbox();
  const now = Date.now();
  const add = (change: Partial<LeaseRecord>) => {
    const { lease_id } = s.lease();
    s.store.updateLease(lease_id, (l) => Object.assign(l, change));
    return lease_id;
  };
  const dead = add({ pid: 1111 });
  const alive = add({ pid: 2222 });
  const elsewhere = add({ pid: 1111, host: "another-machine" });
  const recent = add({ state: "EXITED", ended_at_ms: now - HOUR });
  const old = add({ state: "EXITED", ended_at_ms: now - 8 * 24 * HOUR });
  for (const id of [recent, old]) recordHookReceipt(s.paths, id, { event: "Stop", payload_keys: [], reply_keys: [] });
  assert.equal(s.store.reapDeadLeases(now, hostname(), (pid) => pid === 2222), 1);
  assert.deepEqual([recent, old].map((id) => readHookReceipts(s.paths, id).length), [1, 0], "receipts go with the lease");
  assert.deepEqual(
    [dead, alive, elsewhere, recent, old].map((id) => s.store.getLease(id)?.state),
    ["EXITED", "ACTIVE", "ACTIVE", "EXITED", undefined],
  );
});

test("refuses a lease prefix that fits two sessions", () => {
  const s = sandbox();
  for (const lease_id of ["abc-1", "abc-2"]) s.store.saveLease({ ...s.lease(), lease_id });
  assert.throws(() => s.store.expandLeaseId("abc"), /matches 2 leases/);
  assert.equal(s.store.expandLeaseId("abc-1"), "abc-1");
});

test("a failed probe keeps the last good reading", () => {
  const s = sandbox();
  s.quota("claude:work", { "5h": [0.6, 3] });
  s.quota("claude:work", { "5h": [0, null] }, { status: "auth_err", error: "signed out" });
  const quote = s.store.getWindowQuote("claude:work", "5h");
  assert.deepEqual([quote?.utilization, quote?.status], [0.6, "auth_err"]);
});

test("a spent session moves once its turn has settled, or once it is stuck", () => {
  const now = Date.now();
  const due = (change: Partial<LeaseRecord>) =>
    isRotationDue({ ...sandbox().lease(), heartbeat_at_ms: now, ...change }, now, "/nonexistent");
  assert.equal(due({ state: "ROLLING_OVER", turn_ended_at_ms: now - 1_000 }), false);
  assert.equal(due({ state: "ROLLING_OVER", turn_ended_at_ms: now - 4_000 }), true);
  assert.equal(due({ state: "ROLLING_OVER" }), false);
  assert.equal(due({ state: "ROLLING_OVER", heartbeat_at_ms: now - 6 * MINUTE }), true);
  assert.equal(due({ state: "ACTIVE", heartbeat_at_ms: now - 6 * MINUTE }), false);
  // Interrupted after it asked to move, so no hook says that the turn ended.
  assert.equal(due({ state: "ACTIVE", move_requested: true, heartbeat_at_ms: now - 6 * MINUTE }), true);
});

test("a session does not go straight back to the account it left", () => {
  const s = sandbox();
  const left = leaveAccount(s.store, s.lease("claude:work").lease_id)!;
  assert.ok(heldAccounts(left).get("claude:work")! > Date.now() + MINUTE);
  assert.equal(s.store.getActiveLeases("claude:work").length, 0, "it holds no account while it waits");
});

test("leaves a fallback handoff only for a session low on quota, and not over a fresh one", () => {
  const s = sandbox();
  const { lease_id } = s.lease();
  const file = s.store.handoffFilePath(lease_id);
  const exit = (state: LeaseRecord["state"]) =>
    ensureFallbackHandoffOnExit(s.store, s.store.updateLease(lease_id, (l) => (l.state = state))!);
  assert.equal(exit("ACTIVE"), null);

  writeExplicitHandoff({ store: s.store, lease: s.store.getLease(lease_id)!, summaryMarkdown: "by the agent" });
  exit("ROLLING_OVER");
  assert.match(readFileSync(file, "utf8"), /by the agent/);

  // From before this account's stint, so it says nothing about the work since.
  utimesSync(file, new Date(0), new Date(0));
  exit("ROLLING_OVER");
  assert.doesNotMatch(readFileSync(file, "utf8"), /by the agent/);
});

test("status flags a child that died silently and one that has gone quiet", () => {
  const s = sandbox();
  const parent = s.lease().lease_id;
  const died = s.lease("claude:work", { parent_lease_id: parent, pid: 2 ** 30 }).lease_id;
  const quiet = s.lease("claude:work", { parent_lease_id: parent }).lease_id;
  const { store, paths } = s;
  const { children } = withAgentsStore(paths, (agents) => {
    agents.insertMessage(mail(quiet, parent, "started", { created_at_ms: Date.now() - 40 * MINUTE }));
    return buildAgentsStatusReport({ store, paths, agents, root_lease_id: parent, parent_lease_id_for_unread: parent });
  });
  const suspicion = Object.fromEntries(children.map((c) => [c.child_lease_id, c.suspicion]));
  assert.deepEqual([suspicion[died], suspicion[quiet]], ["zombie", "ipc_stale"]);
});

test("closing a child that is still on its way out waits for it", async () => {
  const s = sandbox();
  writeFileSync(join(s.tmp, "session.mjs"), "setTimeout(() => {}, 2000);\n");
  const proc = spawn(process.execPath, [join(s.tmp, "session.mjs")], { stdio: "ignore" });
  const ended = once(proc, "exit");
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, pid: proc.pid! }).lease_id;
  s.store.updateLease(child, (l) => {
    l.state = "EXITED";
  });
  try {
    const { ok } = await closeChild(s.store, s.paths, { actor_lease_id: parent, child_lease_id: child, force: true });
    assert.ok(ok);
    // It was ending by itself, so nothing signalled it.
    assert.deepEqual(await ended, [0, null]);
  } finally {
    proc.kill("SIGKILL");
  }
});

test("closing a child spares its running children, a reused pid and the user's own window", async () => {
  const s = sandbox();
  const procs = [running(s, "session.mjs"), running(s, "editor.mjs")] as const;
  const [session, stranger] = procs;
  const sessionEnded = once(session, "exit");
  const log = join(s.tmp, "rex.log");
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, pid: stranger.pid! }).lease_id;
  const grandchild = s.lease("claude:work", { parent_lease_id: child, pid: session.pid! }).lease_id;
  withAgentsStore(s.paths, (agents) => {
    agents.insertMessage(mail(child, parent, "done", { kind: "result" }));
    agents.upsertSpawn({
      spawn_id: "s1",
      root_lease_id: parent,
      parent_lease_id: parent,
      child_lease_id: child,
      spawn_seq: 1,
      terminal_backend: "rex",
      backend_handle_json: JSON.stringify({ block_id: "block:users", borrowed: true }),
    });
  });
  const close = (force: boolean) =>
    withEnv({ HUNGRY_AGENTS_REX_BIN: fakeRex, FAKE_REX_LOG: log }, () =>
      closeChild(s.store, s.paths, { actor_lease_id: parent, child_lease_id: child, force }),
    );
  try {
    await assert.rejects(close(false), /1 running child session/);
    assert.equal((await close(true)).ok, true);
    const [, signal] = await sessionEnded;
    // Windows ends a process without saying which signal asked.
    if (process.platform !== "win32") assert.equal(signal, "SIGTERM");
    assert.deepEqual([stranger.exitCode, stranger.signalCode], [null, null]);
    assert.equal(s.store.getLease(grandchild)?.state, "EXITED");
    assert.ok(!existsSync(log) || !readFileSync(log, "utf8").includes("block:users"));
  } finally {
    for (const proc of procs) proc.kill("SIGKILL");
  }
});
