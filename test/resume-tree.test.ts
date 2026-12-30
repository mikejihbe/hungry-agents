import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { mail, runBy, sandbox, writeJsonLines } from "./helpers.js";

const SESSION = "b0361f4e-53b4-4222-bce4-d5a18fc4323c";

/**
 * A stopped child with a handoff, mail waiting for it and a grandchild, under a parent.
 * The fake CLI notes which lease it ran as, hears its SessionStart hook and posts a result.
 */
function tree(parentState: "ACTIVE" | "EXITED") {
  const s = sandbox();
  for (const id of ["claude:work", "agy:default"]) {
    s.account(id, { collector: "manual" });
    s.quotaAll(id, 0.1, 3);
  }
  s.save();
  const record = join(s.tmp, "ran.json");
  const script = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const run = (bin, args, input) => spawnSync(process.execPath, [bin, ...args], { input, encoding: "utf8" }).stdout;
const heard = run(${JSON.stringify(resolve("dist/hook.mjs"))}, ["--harness", "claude", "--event", "SessionStart"], "{}");
run(${JSON.stringify(resolve("dist/cli.mjs"))}, ["agents", "post", "--kind", "result", "--outcome", "succeeded", "--body", "done after resume"]);
require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ lease: process.env.HUNGRY_AGENTS_LEASE_ID, heard }));
`;
  for (const cli of ["claude", "agy"]) s.fakeCli(cli, script);
  for (const cli of ["grok", "opencode"]) s.fakeCli(cli, "#!/bin/sh\nexit 1\n");

  const parent = s.lease("claude:work").lease_id;
  const child = s.lease("claude:work", { parent_lease_id: parent }).lease_id;
  const grandchild = s.lease("claude:work", { parent_lease_id: child }).lease_id;
  const reported = s.lease("claude:work", { parent_lease_id: child }).lease_id;
  const stopped = s.lease("claude:work", { parent_lease_id: child }).lease_id;
  s.store.updateLease(stopped, (l) => {
    l.state = "EXITED";
  });
  withAgentsStore(s.paths, (agents) => agents.insertMessage(mail(reported, child, "all done", { kind: "result" })));
  writeExplicitHandoff({ store: s.store, lease: s.store.getLease(child)!, summaryMarkdown: "half done" });
  s.store.updateLease(child, (l) => {
    l.state = "EXITED";
    l.ended_at_ms = Date.now();
    l.harness_session_id = SESSION;
  });
  if (parentState === "EXITED") {
    s.store.updateLease(parent, (l) => {
      l.state = "EXITED";
    });
  }
  withAgentsStore(s.paths, (agents) => {
    agents.upsertSpawn({
      spawn_id: "spawn-child",
      root_lease_id: parent,
      parent_lease_id: parent,
      child_lease_id: child,
      spawn_seq: 1,
      terminal_backend: "hooks_only",
    });
    agents.endSpawn(child, Date.now());
  });
  const ran = () => JSON.parse(readFileSync(record, "utf8")) as { lease: string; heard: string };
  const toParent = () =>
    withAgentsStore(s.paths, (agents) => agents.listPendingForHook(parent).map((m) => [m.from_lease_id, m.kind, m.body]));
  const inbox = (id: string) => withAgentsStore(s.paths, (agents) => agents.listPendingForHook(id).map((m) => m.body));
  return { ...s, parent, child, grandchild, reported, stopped, record, ran, toParent, inbox };
}

const RESUMES = {
  "resume <lease-id>": (t: ReturnType<typeof tree>) => t.cli("resume", t.child),
  "resume-session <session-id>": (t: ReturnType<typeof tree>) => {
    const logs = join(t.tmp, ".gemini", "antigravity-cli", "brain", SESSION, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeJsonLines(join(logs, "transcript_full.jsonl"), [{ type: "USER_INPUT", content: "fix the bug" }]);
    return t.cli("resume-session", SESSION);
  },
};

for (const [how, resume] of Object.entries(RESUMES)) {
  test(`${how} puts a child back in its place in the tree`, { timeout: 30_000 }, () => {
    const t = tree("ACTIVE");
    const res = resume(t);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(t.ran().lease, t.child);
    const lease = t.store.getLease(t.child)!;
    assert.equal(lease.parent_lease_id, t.parent);
    assert.equal(t.store.getLease(t.grandchild)!.parent_lease_id, t.child);
    assert.equal(withAgentsStore(t.paths, (agents) => agents.getSpawnByChild(t.child))!.ended_at_ms, null);
    assert.deepEqual(
      t.toParent().map(([from, kind]) => [from, kind]),
      [[t.child, "status"], [t.child, "result"]],
    );
    assert.match(t.ran().heard, /child of session/);
    // Only a child still at work is told: mail from a parent reopens a reported child's task.
    assert.match(t.inbox(t.grandchild).join(), /parent session .* is running again/);
    assert.deepEqual([t.inbox(t.reported), t.inbox(t.stopped)], [[], []]);
  });

  test(`${how} tells a child that its parent is not running`, { timeout: 30_000 }, () => {
    const t = tree("EXITED");
    const res = resume(t);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(t.ran().lease, t.child);
    assert.equal(t.store.getLease(t.child)!.parent_lease_id, t.parent);
    assert.match(t.ran().heard, /parent session .* is not running/);
  });
}

test("a child resumed under a parent whose CLI outlived its session is told it is running", { timeout: 30_000 }, () => {
  const t = tree("ACTIVE");
  t.store.updateLease(t.parent, (l) => Object.assign(l, { pid: 2 ** 30, harness: { pid: process.pid } }));
  assert.equal(RESUMES["resume <lease-id>"]!(t).status, 0);
  assert.match(t.ran().heard, /child of session/);
  assert.doesNotMatch(t.ran().heard, /is not running/);
});

test("resume-session says that it copies a session it cannot tell has stopped", { timeout: 30_000 }, () => {
  const t = tree("ACTIVE");
  // In use, and nothing recorded when it started.
  t.store.updateLease(t.child, (l) => Object.assign(l, { state: "ACTIVE", pid: process.pid }));
  const res = RESUMES["resume-session <session-id>"]!(t);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, new RegExp(`Session ${t.child.slice(0, 8)} may still be running, as pid ${process.pid} .* starts a copy`));
  assert.notEqual(t.ran().lease, t.child);
  assert.equal(t.store.getLease(t.grandchild)!.parent_lease_id, t.child);
});

test("a session that is still running is not resumed a second time", { timeout: 30_000 }, async () => {
  const t = tree("ACTIVE");
  const script = join(t.tmp, "session.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const running = spawn(process.execPath, [script], { stdio: "ignore" });
  const owner = runBy(running);
  try {
    t.store.updateLease(t.child, (l) => {
      l.state = "ACTIVE";
      Object.assign(l, owner);
    });
    const res = t.cli("resume", t.child);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /is still running, so there is nothing to resume/);
    assert.equal(existsSync(t.record), false);
    assert.equal(t.store.getLease(t.child)!.pid, running.pid);
  } finally {
    running.kill();
  }
});
