import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { renderHookOutcome } from "../src/hooks/adapters.js";
import { watchForChildMail } from "../src/hooks/mail-watch.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { parseStdinHookPayload } from "../src/hooks/normalize.js";
import { AgentsStore, openAgentsStore } from "../src/orchestration/db.js";
import { announceResume, leaveAccount, moveLease, reopenLease } from "../src/session/rotation.js";
import type { LeaseRecord } from "../src/types.js";
import { mail, sandbox } from "./helpers.js";

function setup(childPid = process.pid) {
  const s = sandbox();
  s.account("claude:work");
  s.account("cursor:work");
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, pid: childPid }).lease_id;
  const agents = openAgentsStore(s.paths);
  const row = (parent_lease_id: string, child_lease_id: string) =>
    agents.upsertSpawn({ spawn_id: child_lease_id, root_lease_id: parent, parent_lease_id, child_lease_id, spawn_seq: 1, terminal_backend: "hooks_only" });
  row(parent, child);
  /** Another running session, spawned by this one. */
  const spawnUnder = (parent_lease_id: string) => {
    const { lease_id } = s.lease("claude:work", { parent_lease_id, pid: process.pid });
    row(parent_lease_id, lease_id);
    return lease_id;
  };
  const post = (kind: "status" | "result", body: string) => agents.insertMessage(mail(child, parent, body, { kind }));
  const watch = () => watchForChildMail({ leaseId: parent, store: s.store, paths: s.paths, pollMs: 10 });
  const set = (lease: string, change: Partial<LeaseRecord>) => s.store.updateLease(lease, (l) => void Object.assign(l, change));
  /** Runs a hook in the child, as its harness would. */
  const childHook = (event: string, payload: object = {}) => {
    const input = parseStdinHookPayload(JSON.stringify({ session_id: "child-session", tool_name: "Bash", ...payload }), event, { HUNGRY_AGENTS_LEASE_ID: child });
    runManagedHookPipeline({ leaseId: child, input, store: s.store, paths: s.paths, harness: "claude", config: s.config });
  };
  /** Whether the parent, having read its mail, still waits for a child. */
  const waits = async () => {
    agents.takeUnread(parent);
    let stillWaiting = false;
    const watching = watch().then(() => stillWaiting);
    await delay(60);
    stillWaiting = true;
    // Ends a watcher that is still going.
    set(parent, { between_accounts: true });
    const waited = await watching;
    set(parent, { between_accounts: false });
    return waited;
  };
  return { ...s, parent, child, agents, row, spawnUnder, post, watch, set, childHook, waits };
}

test("a child result wakes the waiting parent with all unread mail, once", async () => {
  const { parent, agents, post, watch } = setup();
  post("status", "halfway");
  const watching = watch();
  assert.equal(await watch(), undefined, "a second watcher must not run");
  setTimeout(() => post("result", "PR is up"), 50);
  const mail = await watching;
  assert.match(mail ?? "", /halfway[\s\S]*PR is up/);
  assert.equal(agents.countUnread(parent), 0);
  agents.close();
});

test("the watcher stops when no child can still report", async () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  const { agents, watch } = setup(dead);
  assert.equal(await watch(), undefined);
  agents.close();
});

test("a parent still waits when only the CLIs outlived the sessions", async () => {
  const s = setup(2 ** 30);
  for (const id of [s.parent, s.child]) {
    s.store.updateLease(id, (l) => Object.assign(l, { pid: 2 ** 30, harness: { pid: process.pid } }));
  }
  const watching = s.watch();
  setTimeout(() => s.post("result", "PR is up"), 50);
  assert.match((await watching) ?? "", /PR is up/);
  s.agents.close();
});

const stop = (harness: "agy" | "grok", s: ReturnType<typeof setup>, payload: object) => {
  const input = parseStdinHookPayload(JSON.stringify(payload), "Stop", {
    HUNGRY_AGENTS_LEASE_ID: s.parent,
  });
  const verdict = runManagedHookPipeline({
    leaseId: s.parent,
    input,
    store: s.store,
    paths: s.paths,
    harness,
  });
  const out = renderHookOutcome(harness, input, verdict).stdout;
  return out ? (JSON.parse(out) as { decision?: string; reason?: string }) : {};
};

test("agy and grok Stop hooks tell a parent with running children to wait, once", () => {
  for (const [harness, decision, flag] of [
    ["agy", "continue", "continuationActive"],
    ["grok", "block", "stopHookActive"],
  ] as const) {
    const s = setup();
    const first = stop(harness, s, {});
    assert.equal(first.decision, decision);
    assert.ok(first.reason?.includes(`hungry-agents agents wait --lease ${s.parent}`));
    assert.notEqual(stop(harness, s, { [flag]: true }).decision, decision);

    s.post("result", "PR is up");
    const mail = stop(harness, s, { [flag]: true });
    assert.equal(mail.decision, decision);
    assert.match(mail.reason ?? "", /PR is up/);
    assert.equal(s.agents.countUnread(s.parent), 0);
    s.agents.close();
  }
});

test("a running wait lets the parent stop", async () => {
  const s = setup();
  const watching = s.watch();
  assert.equal(stop("agy", s, {}).decision, undefined);
  s.post("result", "done");
  assert.match((await watching) ?? "", /done/);
  s.agents.close();
});

test("a child that already reported is not awaited until the parent writes to it again", async () => {
  const s = setup();
  s.post("result", "done");
  s.agents.markHookPresented(s.agents.listPendingForHook(s.parent).map((m) => m.id));
  assert.equal(stop("agy", s, {}).decision, undefined);
  assert.equal(await s.watch(), undefined);

  s.agents.insertMessage(mail(s.parent, s.child, "one more fix", { created_at_ms: Date.now() + 1000 }));
  assert.equal(stop("agy", s, {}).decision, "continue");
  s.agents.close();
});

// The watcher's half of this is in mail-race.test.ts.
test("a Stop hook delivers a report that lands while it looks for running children", (t) => {
  const s = setup();
  const listSpawns = s.agents.listSpawnsForParent.bind(s.agents);
  let posted = false;
  t.mock.method(AgentsStore.prototype, "listSpawnsForParent", (parent: string) => {
    if (!posted) posted = !!s.post("result", "PR is up");
    return listSpawns(parent);
  });
  assert.match(stop("agy", s, {}).reason ?? "", /PR is up/);
  s.agents.close();
});

test("a child that reports in the middle of its turn is awaited until the turn ends", async () => {
  const s = setup();
  s.store.updateLease(s.child, (l) => void (l.harness_session_id = "child-session"));
  s.post("result", "first half");
  assert.match((await s.watch()) ?? "", /first half/);
  const watching = s.watch();
  setTimeout(() => s.post("result", "second half"), 50);
  assert.match((await watching) ?? "", /second half/);
  s.store.updateLease(s.child, (l) => void (l.turn_ended_at_ms = Date.now()));
  assert.equal(await s.watch(), undefined);
  s.agents.close();
});

test("a Stop hook that hands over one report still asks to wait for the other children", () => {
  const s = setup();
  s.spawnUnder(s.parent);
  s.post("result", "first half");
  assert.match(stop("grok", s, { stopHookActive: true }).reason ?? "", /first half[\s\S]*agents wait --lease/);
  s.agents.close();
});

test("a Stop hook leaves waiting for the child that just reported to the next Stop, which asks once", () => {
  for (const [harness, again] of [["grok", { stopHookActive: true }], ["agy", { continuationActive: true }]] as const) {
    for (const ended of [true, false]) {
      const s = setup();
      s.childHook("PreToolUse");
      s.post("result", "PR is up");
      const first = stop(harness, s, {}).reason ?? "";
      assert.match(first, /PR is up/);
      assert.doesNotMatch(first, /agents wait/);
      if (ended) s.childHook("Stop");
      assert.equal(/agents wait/.test(stop(harness, s, again).reason ?? ""), !ended, `${harness}, turn ended: ${ended}`);
      assert.equal(stop(harness, s, again).reason, undefined);
      s.agents.close();
    }
  }
});

test("a spent child that has reported is not told to run a command it may not", () => {
  for (const state of ["WRAPPING_UP", "ROLLING_OVER"] as const) {
    const s = setup();
    // The one that stops is itself a child.
    const top = s.lease().lease_id;
    s.row(top, s.parent);
    s.spawnUnder(s.parent);
    s.agents.insertMessage(mail(s.parent, top, "all done", { kind: "result" }));
    s.set(s.parent, { state, grace_remaining: 2 });
    assert.equal(stop("grok", s, {}).reason, undefined);
    s.post("result", "PR is up");
    const reason = stop("agy", s, {}).reason ?? "";
    assert.match(reason, /PR is up/);
    assert.doesNotMatch(reason, /agents wait/);
    s.agents.close();
  }
});

test("a reported child is awaited for as long as it may report again", async () => {
  type Setup = ReturnType<typeof setup>;
  const to = (s: Setup, cli: "claude" | "cursor") => ({ account_id: `${cli}:work`, cli, model_spec: s.config.accounts[0]!.models.medium! });
  const report = (s: Setup) => {
    s.childHook("PreToolUse");
    s.post("result", "PR is up");
  };
  const finish = (s: Setup) => {
    report(s);
    s.childHook("Stop");
  };
  const resume = (s: Setup) => {
    finish(s);
    s.set(s.child, { state: "EXITED" });
    const run = { tier: "medium", pid: process.pid, worktree_path: s.tmp, grace_remaining: 4 } as const;
    announceResume(s.store, reopenLease(s.store, s.child, to(s, "claude"), run));
  };
  const move = (s: Setup, cli: "claude" | "cursor") => {
    finish(s);
    s.set(s.child, { move_requested: true });
    leaveAccount(s.store, s.child);
    moveLease(s.store, s.child, to(s, cli), 4);
  };
  const cases: Array<[string, boolean, (s: Setup) => void | Promise<unknown>]> = [
    ["in its turn", true, report],
    ["its turn ended", false, finish],
    ["cleared or compacted since", false, (s) => (finish(s), s.childHook("SessionStart", { source: "clear" }))],
    ["given another turn", true, (s) => (finish(s), s.childHook("PreToolUse"))],
    ["from a background process, after its turn", false, async (s) => {
      s.childHook("PreToolUse");
      s.childHook("Stop");
      await delay(5);
      s.post("result", "late");
    }],
    ["resumed and idle", false, (s) => (resume(s), s.childHook("SessionStart"))],
    ["resumed and at work", true, (s) => (resume(s), s.childHook("PreToolUse"))],
    ["asked to move", true, (s) => (finish(s), void s.set(s.child, { move_requested: true }))],
    ["moved, with no hook run yet", true, async (s) => (await delay(5), report(s), await delay(5), move(s, "claude"))],
    ["moved to a harness without our hooks, then reported", false, async (s) => {
      move(s, "cursor");
      await delay(5);
      s.post("result", "after the move");
    }],
    ["waiting for its own child", true, (s) => (finish(s), void s.spawnUnder(s.child))],
    ["its own child is done", false, async (s) => {
      s.agents.insertMessage(mail(s.spawnUnder(s.child), s.child, "sub-task done", { kind: "result" }));
      await delay(5);
      finish(s);
    }],
    ["out of quota, with a child of its own", false, (s) => (finish(s), s.spawnUnder(s.child), void s.set(s.child, { state: "ROLLING_OVER" }))],
    ["the parent is also its child", false, (s) => (finish(s), s.row(s.child, s.parent))],
  ];
  for (const [why, awaited, arrange] of cases) {
    const s = setup();
    await arrange(s);
    assert.equal(await s.waits(), awaited, why);
    s.agents.close();
  }
});

test("`agents wait` says when it stopped because the session is moving", () => {
  const s = setup();
  s.save();
  assert.match(s.cli("agents", "wait", "--lease", s.lease().lease_id).stdout, /No child results to wait for/);
  s.set(s.parent, { move_requested: true });
  const { stdout } = s.cli("agents", "wait", "--lease", s.parent);
  assert.match(stdout, /moving to another account/);
  assert.doesNotMatch(stdout, /No child results/);
  s.agents.close();
});

test("a parent resumed inside another session still waits for its children", async () => {
  const s = setup();
  const other = s.lease().lease_id;
  s.store.updateLease(s.parent, (l) => void (l.parent_lease_id = other));
  const watching = s.watch();
  setTimeout(() => s.post("result", "PR is up"), 50);
  assert.match((await watching) ?? "", /PR is up/);
  s.agents.close();
});

test("a watcher ends without the mail when the session moves, and does not hold back the next one", async () => {
  for (const move of [{ move_requested: true }, { between_accounts: true }, { started_at_ms: Date.now() + 5_000 }]) {
    const s = setup();
    const left = s.watch();
    s.store.updateLease(s.parent, (l) => void Object.assign(l, move));
    s.post("result", "PR is up");
    assert.equal(await left, undefined, JSON.stringify(move));
    assert.equal(s.agents.countUnread(s.parent), 1);
    s.store.updateLease(s.parent, (l) => void Object.assign(l, { move_requested: false, between_accounts: false }));
    assert.match((await s.watch()) ?? "", /PR is up/);
    s.agents.close();
  }
});

test("a result is not held up by the notes sent before it", async () => {
  const s = setup();
  for (let i = 0; i < 30; i++) s.agents.insertMessage(mail(s.child, s.parent, `note ${i}.`, { kind: "status", created_at_ms: i }));
  s.post("result", "PR is up");
  assert.match((await s.watch()) ?? "", /note 0\.[\s\S]*note 18\.[\s\S]*PR is up/);
  assert.equal(s.agents.countUnread(s.parent), 11);
  assert.equal(await s.watch(), undefined, "notes alone wake nobody");
  assert.equal(s.agents.countUnread(s.parent), 11);
  s.agents.close();
});

test("mail stays unread when marking it fails", (t) => {
  const s = setup();
  s.post("status", "halfway");
  s.post("result", "PR is up");
  const insertAck = s.agents.insertAck.bind(s.agents);
  let acks = 0;
  const failing = t.mock.method(s.agents, "insertAck", (...args: Parameters<typeof insertAck>) => {
    if (++acks === 2) throw new Error("disk full");
    insertAck(...args);
  });
  assert.throws(() => s.agents.takeUnread(s.parent), /disk full/);
  failing.mock.restore();
  // SQLite rolls back by itself on some errors, and a second rollback fails.
  const full = t.mock.method(s.agents, "insertAck", () => {
    s.agents["db"].exec("ROLLBACK");
    throw new Error("disk full");
  });
  assert.throws(() => s.agents.takeUnread(s.parent), /disk full/);
  full.mock.restore();
  assert.equal(s.agents.takeUnread(s.parent).length, 2);
  s.agents.close();
});
