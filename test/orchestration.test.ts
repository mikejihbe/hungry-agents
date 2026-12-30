import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { attachChildSession, resolveResumeParent } from "../src/orchestration/attach.js";
import { closeChild } from "../src/orchestration/close.js";
import { agentsDbPath, openAgentsStore, withAgentsStore } from "../src/orchestration/db.js";
import { agentsContextBlock, drainAgentsForHook } from "../src/orchestration/hook-drain.js";
import { listDescendantLeases, resolveRootLeaseId } from "../src/orchestration/root-lease.js";
import { formatSessionTree } from "../src/cli/session-tree-view.js";
import { buildSessionTree } from "../src/orchestration/session-list.js";
import { buildAgentsStatusReport } from "../src/orchestration/status.js";
import { clearSupervisorPid, isSupervisorAlive, writeSupervisorPid } from "../src/orchestration/supervisor.js";
import { DEFAULT_TERMINAL_BACKEND_ID, listTerminalBackends } from "../src/orchestration/terminal-backends/registry.js";
import { buildChildIntrospectionBundle } from "../src/smoke/child-introspect.js";
import { mail, runBy, sandbox, withEnv, writeJson, writeJsonLines, fakeProgram, tempDir } from "./helpers.js";

const fakeRex = fakeProgram(tempDir(), "rex", readFileSync(resolve("test/fixtures/fake-rex.mjs"), "utf8"));

const DAY = 24 * 3_600_000;

/** A parent session with one child, and no terminal backend. */
function family() {
  const s = sandbox();
  const parent = s.lease().lease_id;
  const child = s.lease("claude:personal", { parent_lease_id: parent }).lease_id;
  return { ...s, parent, child };
}

test("agents store insert, unread, vacuum, across root streams", () => {
  const { paths } = sandbox();
  withAgentsStore(paths, (db) => {
    const msg = db.insertMessage(mail("parent", "child", "hello", { root_lease_id: "one" }));
    assert.equal(db.countUnread("child"), 1);
    db.markHookPresented([msg.id]);
    assert.equal(db.countUnread("child"), 0);

    db.insertMessage(mail("p2", "c2", "b", { root_lease_id: "two" }));
    assert.deepEqual(db.listRootLeaseIds().sort(), ["one", "two"]);

    db.insertMessage(mail("parent", "child", "old", { created_at_ms: Date.now() - 100 * DAY }));
    assert.equal(db.vacuumOlderThan(Date.now() - 90 * DAY).messages, 1);
    db.compactStore();
  });
  assert.equal(agentsDbPath(paths), join(paths.orchestrationDir, "agents.sqlite"));
});

test("root lease resolution and descendants", () => {
  const { store, lease, parent, child } = family();
  const grandchild = lease("claude:work", { parent_lease_id: child }).lease_id;
  assert.equal(resolveRootLeaseId(store, grandchild), parent);
  assert.equal(listDescendantLeases(store, parent).length, 2);
});

test("status flags a child whose heartbeat went stale", () => {
  const { store, paths, parent, child } = family();
  store.updateLease(child, (l) => {
    l.heartbeat_at_ms = Date.now() - 20 * 60_000;
  });
  const { children } = withAgentsStore(paths, (agents) =>
    buildAgentsStatusReport({ store, paths, agents, root_lease_id: parent, parent_lease_id_for_unread: parent }),
  );
  assert.deepEqual(children.map((c) => c.suspicion), ["heartbeat_stale"]);
});

test("hook drain presents mail once", () => {
  const { store, paths, parent, child } = family();
  withAgentsStore(paths, (agents) => agents.insertMessage(mail(parent, child, "finish the tests", { root_lease_id: parent })));
  const drain = () => drainAgentsForHook({ leaseId: child, event: "PreToolUse", store, paths });
  assert.match(drain() ?? "", /overseer[\s\S]*finish the tests/);
  assert.equal(drain(), undefined);
});

test("supervisor pid lifecycle", () => {
  const { paths } = sandbox();
  const alive = () => isSupervisorAlive(paths, "root");
  assert.equal(alive(), false);
  writeSupervisorPid(paths, "root");
  assert.equal(alive(), true);
  clearSupervisorPid(paths, "root");
  assert.equal(alive(), false);
});

test("hooks_only is the default terminal backend and needs nothing installed", async () => {
  assert.equal(DEFAULT_TERMINAL_BACKEND_ID, "hooks_only");
  const list = await withEnv({ HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" }, () => listTerminalBackends(sandbox().paths));
  const available = Object.fromEntries(list.map((b) => [b.id, b.available]));
  assert.deepEqual([available["hooks_only"], available["rex"]], [true, false]);
});

test("a resumed session rejoins its parent and takes a tree title", () => {
  const { store, paths, lease, tmp, env, parent, child: old } = family();
  store.updateLease(old, (l) => {
    l.harness_session_id = "session-1";
    l.state = "EXITED";
  });
  assert.equal(resolveResumeParent(store, "session-1", undefined, {}), parent);
  assert.equal(resolveResumeParent(store, "unknown", undefined, {}), null);

  const log = join(tmp, "rex.log");
  const child = lease("claude:work", { parent_lease_id: parent });
  attachChildSession(store, paths, child, {
    ...env,
    HUNGRY_AGENTS_REX_BIN: fakeRex,
    FAKE_REX_LOG: log,
    REX_BLOCK: "block:mine",
    REX_SERVER: "fake",
    FAKE_REX_BLOCKS_JSON: JSON.stringify([{ block_id: "block:mine", window_id: "window:mine" }]),
  });
  assert.match(readFileSync(log, "utf8"), /"rename".*window:mine.*↳ #1 claude/);
  const spawned = withAgentsStore(paths, (agents) => agents.getSpawnByChild(child.lease_id));
  assert.equal(spawned?.parent_lease_id, parent);
  assert.match(spawned?.backend_handle_json ?? "", /"borrowed":true/);
});

test("only an ancestor closes a child, and only after its result unless forced", async () => {
  const s = sandbox();
  const script = join(s.tmp, "session.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const proc = spawn(process.execPath, [script], { stdio: "ignore" });
  const parent = s.lease().lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent, ...runBy(proc) }).lease_id;
  const close = (actor_lease_id: string, child_lease_id: string, force = false) =>
    closeChild(s.store, s.paths, { actor_lease_id, child_lease_id, force });
  try {
    await assert.rejects(close(child, parent, true), /not a child/);
    await assert.rejects(close(parent, child), /not posted a result/);
    withAgentsStore(s.paths, (agents) => agents.insertMessage(mail(child, parent, "done", { kind: "result" })));
    assert.equal((await close(parent, child)).ok, true);
    assert.equal(s.store.getLease(child)?.state, "EXITED");
  } finally {
    proc.kill("SIGKILL");
  }
});

test("sessions list by title, hide finished ones and accept id prefixes", () => {
  const { store, paths, lease, tmp } = sandbox();
  const transcript = join(paths.profilesDir, "claude__work", "projects", "p", "s-1.jsonl");
  writeJson(transcript, null);
  writeJsonLines(transcript, [
    { type: "ai-title", aiTitle: "Generated" },
    { type: "custom-title", customTitle: "My thread" },
  ]);
  const live = lease().lease_id;
  store.updateLease(live, (l) => {
    l.harness_session_id = "s-1";
  });
  const finished = lease().lease_id;
  store.updateLease(finished, (l) => {
    l.state = "EXITED";
  });

  // No terminal backend at all.
  const tree = buildSessionTree(store, paths, { HUNGRY_AGENTS_REX_BIN: join(tmp, "no-rex") });
  const text = formatSessionTree(tree);
  assert.match(text, /● \w{8} {2}RUNNING {3}claude:work {7}My thread/);
  assert.match(text, /1 finished hidden/);
  assert.ok(!text.includes(finished.slice(0, 8)));
  assert.ok(!text.includes("\x1b["));
  assert.ok(formatSessionTree(tree, { color: true }).includes("\x1b["));
  assert.ok(formatSessionTree(tree, { showDone: true }).includes("DONE"));

  assert.equal(store.expandLeaseId(live.slice(0, 8)), live);
  assert.equal(store.expandLeaseId("nope"), "nope");
});

test("a child's introspection bundle holds its result and the mail its parent will see", async () => {
  const { store, paths, parent, child } = family();
  const agents = openAgentsStore(paths);
  try {
    agents.insertMessage(mail(child, parent, "SMOKED-claude", { kind: "result", metadata: { outcome: "succeeded" } }));
    const bundle = await buildChildIntrospectionBundle({
      paths,
      store,
      agents,
      harness: "claude",
      backend: "hooks_only",
      parentLeaseId: parent,
      rootLeaseId: parent,
      childLeaseId: child,
      spawnId: "spawn-1",
      backendHandleJson: null,
      terminalCapture: { source: "test", text: "line\nSMOKED-claude\n" },
      probeQuota: false,
    });
    assert.equal(bundle.result_message?.body, "SMOKED-claude");
    const preview = bundle.parent_mail_preview.hook_context_block;
    assert.match(preview, /unread message/);
    assert.equal(preview, agentsContextBlock(agents.listPendingForHook(parent)));
    assert.ok(bundle.cli_hints.some((hint) => hint.includes("agents tail")));
  } finally {
    agents.close();
  }
});
