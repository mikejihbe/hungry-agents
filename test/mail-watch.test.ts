import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { renderHookOutcome } from "../src/hooks/adapters.js";
import { watchForChildMail } from "../src/hooks/mail-watch.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { parseStdinHookPayload } from "../src/hooks/normalize.js";
import { AgentsStore, openAgentsStore } from "../src/orchestration/db.js";
import { mail, sandbox } from "./helpers.js";

function setup(childPid = process.pid) {
  const s = sandbox();
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, pid: childPid }).lease_id;
  const agents = openAgentsStore(s.paths);
  agents.upsertSpawn({
    spawn_id: "s1",
    root_lease_id: parent,
    parent_lease_id: parent,
    child_lease_id: child,
    spawn_seq: 1,
    terminal_backend: "hooks_only",
  });
  const post = (kind: "status" | "result", body: string) => agents.insertMessage(mail(child, parent, body, { kind }));
  const watch = () => watchForChildMail({ leaseId: parent, store: s.store, paths: s.paths, pollMs: 10 });
  return { ...s, parent, child, agents, post, watch };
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
  const listSpawns = s.agents.listSpawnsForRoot.bind(s.agents);
  let posted = false;
  t.mock.method(AgentsStore.prototype, "listSpawnsForRoot", (root: string) => {
    if (!posted) posted = !!s.post("result", "PR is up");
    return listSpawns(root);
  });
  assert.match(stop("agy", s, {}).reason ?? "", /PR is up/);
  s.agents.close();
});
