import { readHookReceipts, recordHookReceipt } from "../src/hooks/receipts.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { ensureFallbackHandoffOnExit, writeExplicitHandoff } from "../src/handoff/fallback.js";
import { closeChild } from "../src/orchestration/close.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { buildAgentsStatusReport } from "../src/orchestration/status.js";
import { heldAccounts, isRotationDue, leaveAccount, reopenLease } from "../src/session/rotation.js";
import { buildSessionTree } from "../src/orchestration/session-list.js";
import { machineId, startOf } from "../src/state/processes.js";
import type { LeaseRecord } from "../src/types.js";
import { HOUR, mail, runBy, type Sandbox, sandbox, withEnv, fakeProgram, tempDir, until } from "./helpers.js";

const fakeRex = fakeProgram(tempDir(), "rex", readFileSync(resolve("test/fixtures/fake-rex.mjs"), "utf8"));

const MINUTE = 60_000;

/** A process that stays until killed. */
function running(s: Sandbox, script: string, setup = "") {
  writeFileSync(join(s.tmp, script), `${setup}\nsetInterval(() => {}, 1000);\n`);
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
  const orphan = add({ pid: 1111, harness: { pid: 2222, started: "then" } });
  const elsewhere = add({ pid: 1111, host: "another-machine", machine: "another" });
  const renamed = add({ pid: 1111, host: "old-name" });
  const recent = add({ state: "EXITED", ended_at_ms: now - HOUR });
  const old = add({ state: "EXITED", ended_at_ms: now - 8 * 24 * HOUR });
  for (const id of [recent, old]) recordHookReceipt(s.paths, id, { event: "Stop", payload_keys: [], reply_keys: [] });
  assert.equal(s.store.reapDeadLeases(now, (pid) => pid === 2222), 2);
  assert.deepEqual([recent, old].map((id) => readHookReceipts(s.paths, id).length), [1, 0], "receipts go with the lease");
  assert.deepEqual(
    [dead, alive, orphan, elsewhere, renamed, recent, old].map((id) => s.store.getLease(id)?.state),
    ["EXITED", "ACTIVE", "ACTIVE", "ACTIVE", "EXITED", "EXITED", undefined],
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
  const child = s.lease("claude:work", { parent_lease_id: parent, ...runBy(proc) }).lease_id;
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
  const child = s.lease("claude:work", { parent_lease_id: parent, pid: stranger.pid!, pid_started: "before that" }).lease_id;
  const grandchild = s.lease("claude:work", { parent_lease_id: child, ...runBy(session) }).lease_id;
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

const resume = (s: Sandbox, id: string) =>
  reopenLease(
    s.store,
    id,
    { account_id: "claude:work", cli: "claude", model_spec: { role: "primary", optimistic_turn_cost: 0 } },
    { tier: "medium", pid: process.pid, worktree_path: s.tmp, grace_remaining: 4 },
  );

test("a CLI that outlives its session keeps it from being resumed, and close ends it", { timeout: 30_000 }, async () => {
  const s = sandbox();
  const up = join(s.tmp, "up");
  const cli = running(s, "cli.mjs", `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(up)}, "");`);
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, pid: 2 ** 30 }).lease_id;
  s.store.updateLease(child, (l) => (l.harness = { pid: cli.pid!, started: startOf(cli.pid!) }));
  try {
    await until("the CLI to start", () => existsSync(up));
    assert.equal(s.store.reapDeadLeases(), 0);
    const { store, paths } = s;
    const report = withAgentsStore(paths, (agents) =>
      buildAgentsStatusReport({ store, paths, agents, root_lease_id: parent, parent_lease_id_for_unread: parent }),
    );
    assert.deepEqual(report.children.map((c) => [c.pid, c.process_alive, c.suspicion]), [[cli.pid, true, "ok"]]);
    const [root] = buildSessionTree(store, paths, { HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" });
    assert.deepEqual(root!.children.map((c) => [c.lease_id, c.running]), [[child, true]]);
    assert.throws(() => resume(s, child), new RegExp(`CLI of session .* is still running, as pid ${cli.pid}`));
    const { ok } = await closeChild(s.store, s.paths, { actor_lease_id: parent, child_lease_id: child, force: true });
    assert.deepEqual([ok, s.store.getLease(child)!.state], [true, "EXITED"]);
    assert.equal(resume(s, child).harness, undefined);
  } finally {
    cli.kill("SIGKILL");
  }
});

type Change = { [K in keyof LeaseRecord]?: LeaseRecord[K] | undefined };

/** Leases whose pid is in use here, by a process that nothing ties to the session. */
const UNSURE: Record<string, Change> = {
  "no start time was recorded": {},
  "only its host name was recorded, and that has changed": { host: "old-name", machine: undefined },
  "it ran on another machine": { host: "another-machine", machine: "another" },
};

for (const [why, change] of Object.entries(UNSURE)) {
  test(`a session is neither closed nor resumed when ${why}`, { timeout: 30_000 }, async () => {
    const s = sandbox();
    const proc = running(s, "session.mjs");
    const parent = s.lease().lease_id;
    const child = s.lease("claude:work", { parent_lease_id: parent, pid: proc.pid! }).lease_id;
    s.store.updateLease(child, (l) => Object.assign(l, change));
    try {
      assert.throws(() => resume(s, child), /Cannot tell whether session .* is still running/);
      const { closed } = await closeChild(s.store, s.paths, { actor_lease_id: parent, child_lease_id: child, force: true });
      assert.equal(closed[0]!.stopped, false);
      assert.match(closed[0]!.detail, /cannot tell whether pid/);
      assert.deepEqual([proc.exitCode, proc.signalCode, s.store.getLease(child)!.state], [null, null, "ACTIVE"]);
      // The session wrote this as it ended, so whatever has its pid now is something else.
      s.store.updateLease(child, (l) => (l.state = "EXITED"));
      assert.equal(resume(s, child).pid, process.pid);
    } finally {
      proc.kill("SIGKILL");
    }
  });
}

/** Leases of a crashed session, whose pid is not in use here. */
const GONE: Record<string, [Change, stopped: boolean]> = {
  "an old host name and no machine id": [{ host: "old-name", machine: undefined }, true],
  "an old host name in place of a machine id": [{ host: "old-name", machine: "old-name" }, true],
  "another machine's id": [{ host: "another-machine", machine: "another" }, false],
};

for (const [what, [change, stopped]] of Object.entries(GONE)) {
  test(`a crashed session with ${what} can${stopped ? "" : "not"} be closed and resumed`, async () => {
    const s = sandbox();
    const parent = s.lease().lease_id;
    const child = s.lease("claude:work", { parent_lease_id: parent, pid: 2 ** 30 }).lease_id;
    const crashed = s.store.updateLease(child, (l) => Object.assign(l, change))!;
    // Reaping asks nobody, so it needs to know that the pid was one of ours.
    assert.equal(s.store.reapDeadLeases(), 0);
    const { ok } = await closeChild(s.store, s.paths, { actor_lease_id: parent, child_lease_id: child, force: true });
    assert.deepEqual([ok, s.store.getLease(child)!.state], [stopped, stopped ? "EXITED" : "ACTIVE"]);
    s.store.saveLease(crashed);
    if (stopped) assert.equal(resume(s, child).pid, process.pid);
    else assert.throws(() => resume(s, child), /Cannot tell .* start a copy: hungry-agents resume-session/);
  });
}

test("closing says which sessions under a child it cannot tell about", async () => {
  const s = sandbox();
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, pid: 2 ** 30 }).lease_id;
  // Nothing recorded when this pid started.
  s.lease("claude:work", { parent_lease_id: child });
  withAgentsStore(s.paths, (agents) => agents.insertMessage(mail(child, parent, "done", { kind: "result" })));
  const closing = closeChild(s.store, s.paths, { actor_lease_id: parent, child_lease_id: child });
  await assert.rejects(closing, new RegExp(`Cannot tell whether 1 child session.* as pid ${process.pid}\\.`));
});

test("machines that share a Linux machine id are told apart by the pids they see", { skip: process.platform !== "linux" }, () => {
  const [id, boot, pids] = machineId().split(" ");
  assert.equal(id, readFileSync("/etc/machine-id", "utf8").trim());
  assert.equal(boot, readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
  assert.match(pids!, /^pid:\[\d+\]$/);
});

test("close leaves alone a session that was resumed while it waited", async () => {
  const s = sandbox();
  const proc = running(s, "session.mjs");
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, ...runBy(proc) }).lease_id;
  // Before close has looked again, a new session takes the lease.
  proc.once("exit", () => resume(s, child));
  const { closed } = await closeChild(s.store, s.paths, { actor_lease_id: parent, child_lease_id: child, force: true });
  assert.match(closed[0]!.detail, /resumed meanwhile/);
  assert.deepEqual([closed[0]!.stopped, s.store.getLease(child)!.state], [false, "ACTIVE"]);
});
