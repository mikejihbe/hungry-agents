import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderHookOutcome } from "../src/hooks/adapters.js";
import { watchForChildMail } from "../src/hooks/mail-watch.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { parseStdinHookPayload } from "../src/hooks/normalize.js";
import { openAgentsStore } from "../src/orchestration/db.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";

function setup(childPid = process.pid) {
  const tmp = mkdtempSync(join(tmpdir(), "ha-watch-"));
  const paths = resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: join(tmp, "state") });
  const store = new FsStateStore(paths);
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
    }).lease_id;
  const parent = lease(null, process.pid);
  const child = lease(parent, childPid);
  const agents = openAgentsStore(paths);
  agents.upsertSpawn({
    spawn_id: "s1",
    root_lease_id: parent,
    parent_lease_id: parent,
    child_lease_id: child,
    spawn_seq: 1,
    terminal_backend: "hooks_only",
  });
  const post = (kind: "status" | "result", body: string) =>
    agents.insertMessage({
      root_lease_id: parent,
      from_lease_id: child,
      to_lease_id: parent,
      kind,
      deliver: "hook",
      body,
    });
  return { paths, store, parent, child, agents, post };
}

test("a child result wakes the waiting parent with all unread mail, once", async () => {
  const { paths, store, parent, agents, post } = setup();
  post("status", "halfway");
  const watching = watchForChildMail({ leaseId: parent, store, paths, pollMs: 10 });
  assert.equal(
    await watchForChildMail({ leaseId: parent, store, paths, pollMs: 10 }),
    undefined,
    "a second watcher must not run",
  );
  setTimeout(() => post("result", "PR is up"), 50);
  const mail = await watching;
  assert.match(mail ?? "", /halfway[\s\S]*PR is up/);
  assert.equal(agents.countUnread(parent), 0);
  agents.close();
});

test("the watcher stops when no child can still report", async () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  const { paths, store, parent, agents } = setup(dead);
  assert.equal(await watchForChildMail({ leaseId: parent, store, paths, pollMs: 10 }), undefined);
  agents.close();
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
  const watching = watchForChildMail({ leaseId: s.parent, store: s.store, paths: s.paths, pollMs: 10 });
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
  assert.equal(await watchForChildMail({ leaseId: s.parent, store: s.store, paths: s.paths, pollMs: 10 }), undefined);

  s.agents.insertMessage({
    root_lease_id: s.parent,
    from_lease_id: s.parent,
    to_lease_id: s.child,
    kind: "context",
    deliver: "hook",
    body: "one more fix",
    created_at_ms: Date.now() + 1000,
  });
  assert.equal(stop("agy", s, {}).decision, "continue");
  s.agents.close();
});
