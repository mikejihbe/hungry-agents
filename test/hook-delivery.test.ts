/** What each harness is told by our hooks, without driving a live TUI. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderHookOutcome, renderNoLeaseOutcome } from "../src/hooks/adapters.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { drainAgentsForHook } from "../src/orchestration/hook-drain.js";
import { parseStdinHookPayload } from "../src/hooks/normalize.js";
import type { HookVerdict, NormalizedHookInput } from "../src/scheduler/rollover-types.js";
import { mail, sandbox } from "./helpers.js";

const render = (harness: "claude" | "grok" | "agy", event: NormalizedHookInput["event"], systemNotice?: string) =>
  renderHookOutcome(
    harness,
    { event, leaseId: "x", cwd: "/", category: "shell" },
    { allow: true, leaseState: "ACTIVE", graceRemaining: 1, maxUtilization: 0, systemNotice } satisfies HookVerdict,
  ).stdout;

test("agy gets no decision on allowed tools, so its permission prompts stay", () => {
  assert.equal(renderNoLeaseOutcome("agy", "PreToolUse").stdout, "");
  assert.equal(render("agy", "PreToolUse"), "");
});

test("claude and grok notices are nested under hookSpecificOutput", () => {
  for (const [harness, hookEventName] of [["claude", "PostToolUse"], ["grok", "PreToolUse"], ["grok", "PostToolUse"]] as const) {
    const reply = JSON.parse(render(harness, hookEventName, "draining"));
    assert.deepEqual(reply.hookSpecificOutput, { hookEventName, additionalContext: "draining" });
    assert.equal(reply.additionalContext, undefined);
  }
});

test("a notice alone does not keep grok going at Stop", () => {
  assert.equal(render("grok", "Stop", "draining"), "");
});

test("an unmanaged grok session may use its tools", () => {
  assert.deepEqual(JSON.parse(renderNoLeaseOutcome("grok", "PreToolUse").stdout), { decision: "allow" });
});

test("agy's PostInvocation is a finished tool", () => {
  assert.equal(parseStdinHookPayload("{}", "PostInvocation", {}).event, "PostToolUse");
});

function session(harness: "claude" | "agy" | "grok" | "opencode") {
  const s = sandbox();
  const account = s.account(`${harness}:default`);
  s.save();
  const leaseId = s.lease(account.id).lease_id;
  const run = (event: NormalizedHookInput["event"], more: Partial<NormalizedHookInput> = {}) =>
    runManagedHookPipeline({
      leaseId,
      input: { event, leaseId, cwd: s.tmp, category: "other", ...more },
      harness,
      config: s.config,
      store: s.store,
      paths: s.paths,
    }).systemNotice;
  return { ...s, account, leaseId, run };
}
const agySession = () => session("agy");

test("mail stays unread on an event that cannot show it", () => {
  for (const [harness, event, state] of [
    ["claude", "Stop", "ACTIVE"],
    ["agy", "PostToolUse", "ACTIVE"],
    // About to move, so its mail is for the next account.
    ["agy", "Stop", "ROLLING_OVER"],
    ["grok", "Stop", "ROLLING_OVER"],
  ] as const) {
    const s = session(harness);
    s.store.updateLease(s.leaseId, (l) => (l.state = state));
    const unread = withAgentsStore(s.paths, (agents) => {
      agents.insertMessage(mail("child", s.leaseId, "Poem done", { kind: "result" }));
      s.run(event);
      return agents.countUnread(s.leaseId);
    });
    assert.equal(unread, 1, `${harness} ${event}`);
  }
});

test("mail and notices wait when the answer would not reach the session's own model", () => {
  for (const [why, event, input, lease] of [
    ["a denied call shows only the reason", "PreToolUse", {}, { state: "ROLLING_OVER" }],
    ["a subagent reads the answer", "PostToolUse", { inSubagent: true }, {}],
    ["asked to move", "PostToolUse", {}, { move_requested: true }],
    ["wrapping up", "PreToolUse", { category: "self_mcp" }, { state: "WRAPPING_UP" }],
  ] as const) {
    const s = session("claude");
    s.store.updateLease(s.leaseId, (l) => void Object.assign(l, { pending_notice: "server added" }, lease));
    withAgentsStore(s.paths, (agents) => {
      // Once it has reported it no longer moves for its quota, only when asked to.
      if (why.startsWith("a denied")) agents.insertMessage(mail(s.leaseId, "parent", "all done", { kind: "result" }));
      agents.insertMessage(mail("child", s.leaseId, "Poem done", { kind: "result" }));
    });
    assert.doesNotMatch(s.run(event, input) ?? "", /server added|Poem done/, why);
    s.store.updateLease(s.leaseId, (l) => void Object.assign(l, { move_requested: false, state: "ACTIVE" }));
    assert.match(s.run("PostToolUse") ?? "", /server added[\s\S]*Poem done/, why);
  }
});

test("a spent child that has reported does not move, so it still gets its mail", () => {
  const s = session("claude");
  s.store.updateLease(s.leaseId, (l) => (l.state = "ROLLING_OVER"));
  withAgentsStore(s.paths, (agents) => {
    agents.insertMessage(mail(s.leaseId, "parent", "all done", { kind: "result" }));
    agents.insertMessage(mail("grandchild", s.leaseId, "Poem done", { kind: "result" }));
  });
  assert.match(s.run("PostToolUse") ?? "", /Poem done/);
});

test("claude and grok name the subagent that makes a call", () => {
  const inSubagent = (payload: object) => parseStdinHookPayload(JSON.stringify(payload), "PostToolUse", {}).inSubagent;
  assert.equal(inSubagent({ agent_id: "a1", agent_type: "Explore" }), true);
  assert.equal(inSubagent({ subagentType: "explore", agent_type: "explore" }), true, "grok");
  assert.equal(inSubagent({ agent_type: "Explore" }), false, "a main session run as an agent");
});

test("a pending notice is given once", () => {
  const s = session("claude");
  s.store.updateLease(s.leaseId, (l) => (l.pending_notice = "server added"));
  assert.match(s.run("PostToolUse") ?? "", /server added/);
  assert.doesNotMatch(s.run("PostToolUse") ?? "", /server added/);
});

test("agy and opencode are warned on PreInvocation once per quota state", () => {
  for (const harness of ["agy", "opencode"] as const) {
    const s = session(harness);
    s.store.updateLease(s.leaseId, (l) => (l.state = "DRAINING"));
    assert.match(s.run("PreInvocation") ?? "", /draining/, harness);
    assert.equal(s.run("PreInvocation"), undefined, harness);
  }
});

test("agy's SessionStart carries the lease preamble", () => {
  const s = agySession();
  const notice = s.run("SessionStart") ?? "";
  assert.match(notice, /Quota-managed session active/);
  assert.ok(notice.includes(s.leaseId));
  const sent = JSON.parse(render("agy", "SessionStart", notice));
  assert.match(sent.injectSteps[0].systemMessage.systemMessage, /Quota-managed/);
});

test("a child's result reaches agy through PreInvocation injectSteps", () => {
  const s = agySession();
  const child = s.lease(s.account.id, { parent_lease_id: s.leaseId }).lease_id;
  withAgentsStore(s.paths, (agents) => agents.insertMessage(mail(child, s.leaseId, "Poem done", { kind: "result" })));
  const notice = drainAgentsForHook({ leaseId: s.leaseId, event: "PreToolUse", store: s.store, paths: s.paths });
  assert.match(render("agy", "PreInvocation", notice), /injectSteps.*\[hungry-agents overseer\].*Poem done/);
});
