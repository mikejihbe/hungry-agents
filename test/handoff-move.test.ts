import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { beforeEach, describe, it } from "node:test";
import { markFinished, writeExplicitHandoff } from "../src/handoff/fallback.js";
import { type HookHarness, renderHookOutcome } from "../src/hooks/adapters.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { hasReported, isRotationDue, pickRequestedMove } from "../src/session/rotation.js";
import { SMOKE_DRAIN_ENV } from "../src/scheduler/rollover-engine.js";
import type { LeaseRecord } from "../src/types.js";
import { mail, type Sandbox, sandbox } from "./helpers.js";

let s: Sandbox;
let store: Sandbox["store"];
let lease: LeaseRecord;

beforeEach(() => {
  s = sandbox();
  store = s.store;
  lease = s.lease("claude:a");
});

const due = () => {
  const current = store.getLease(lease.lease_id)!;
  return isRotationDue(current, Date.now() + 10_000, store.handoffFilePath(lease.lease_id));
};
const set = (change: Partial<LeaseRecord>) => store.updateLease(lease.lease_id, (l) => Object.assign(l, change));

describe("proactive handoff", () => {
  it("moves a draining session whose handoff file was written by hand", () => {
    set({ state: "DRAINING", turn_ended_at_ms: Date.now() });
    assert.equal(due(), false);
    writeExplicitHandoff({ store, lease, summaryMarkdown: "x" });
    set({ handoff_path: null });
    writeFileSync(store.handoffFilePath(lease.lease_id), "by hand");
    assert.equal(due(), true);
  });

  it("stays on a healthy account unless asked to move", () => {
    set({ turn_ended_at_ms: Date.now() });
    const kept = writeExplicitHandoff({ store, lease, summaryMarkdown: "x" });
    assert.match(kept.next, /session stays/);
    assert.equal(due(), false);
    const moved = writeExplicitHandoff({ store, lease, summaryMarkdown: "x", move: true });
    assert.match(moved.next, /new session/);
    assert.equal(due(), true);
  });

  it("waits for the turn to end", () => {
    writeExplicitHandoff({ store, lease, summaryMarkdown: "x", move: true });
    assert.equal(due(), false);
  });
});

/** What each harness's Stop reply must say to keep the agent going. */
const KEEP_GOING: Record<HookHarness, string> = {
  claude: "block",
  codex: "block",
  grok: "block",
  agy: "continue",
  opencode: "",
};

for (const harness of Object.keys(KEEP_GOING) as HookHarness[]) {
  describe(`handoff at Stop: ${harness}`, () => {
    const stop = () => {
      const { id } = s.account(`${harness}:a`);
      set({ account_id: id, cli: harness });
      const input = { event: "Stop", category: "other", cwd: s.tmp } as never;
      const { paths, config } = s;
      const verdict = runManagedHookPipeline({ harness, leaseId: lease.lease_id, input, paths, config, store });
      return { verdict, out: renderHookOutcome(harness, input, verdict).stdout };
    };

    it("sends a draining agent back once", () => {
      set({ state: "DRAINING" });
      const reply = JSON.parse(stop().out);
      assert.match(reply.reason ?? reply.continueWith, /record a handoff/);
      if (KEEP_GOING[harness]) assert.equal(reply.decision, KEEP_GOING[harness]);
      assert.equal(stop().verdict.continueWith, undefined);
    });

    it("leaves a child that has reported its result alone", () => {
      set({ state: "DRAINING", parent_lease_id: "parent" });
      withAgentsStore(s.paths, (agents) =>
        agents.insertMessage(mail(lease.lease_id, "parent", "done", { kind: "result" })),
      );
      assert.doesNotMatch(stop().verdict.continueWith ?? "", /record a handoff/);
    });

    it("tells it what to do instead if its task is finished", () => {
      set({ state: "DRAINING" });
      const nudge = stop().verdict.continueWith!;
      assert.match(nudge, /child posts its result/);
      assert.match(nudge, /handoff --done/);
    });

    it("leaves a session that said it is finished alone, until it is given more to do", () => {
      set({ state: "DRAINING" });
      markFinished(store, store.getLease(lease.lease_id)!);
      assert.equal(stop().verdict.continueWith, undefined);
      assert.equal(store.getLease(lease.lease_id)!.finished, true);
      const input = { event: harness === "agy" ? "PreInvocation" : "PreToolUse", category: "other", cwd: s.tmp } as never;
      runManagedHookPipeline({ harness, leaseId: lease.lease_id, input, paths: s.paths, config: s.config, store });
      assert.equal(store.getLease(lease.lease_id)!.finished, undefined);
    });
  });
}

describe("saying the task is finished", () => {
  it("takes back a handoff or a move, and either takes it back", () => {
    set({ state: "DRAINING", turn_ended_at_ms: Date.now() });
    writeExplicitHandoff({ store, lease, summaryMarkdown: "x", move: true });
    markFinished(store, lease);
    assert.equal(due(), false);
    assert.equal(store.listUnclaimedHandoffs().length, 0);
    writeExplicitHandoff({ store, lease, summaryMarkdown: "x" });
    assert.equal(due(), true);
  });

  it("is refused from a child, which has to report", () => {
    assert.throws(() => markFinished(store, { ...lease, parent_lease_id: "parent" }), /posting its result/);
  });
});

describe("an opencode Stop, whose notice is dropped", () => {
  it("leaves the quota warning to be said at the next model call", () => {
    s.account("opencode:a");
    set({ account_id: "opencode:a", cli: "opencode", state: "WRAPPING_UP" });
    const input = { event: "Stop", category: "other", cwd: s.tmp } as never;
    const { paths, config } = s;
    runManagedHookPipeline({ harness: "opencode", leaseId: lease.lease_id, input, paths, config, store });
    assert.equal(store.getLease(lease.lease_id)!.notified_state, undefined);
  });
});

// The smoke matrix drains a child to see its Stop hook ask for a handoff. A warning
// any earlier has the child write one unasked, and then there is nothing to ask for.
describe("the smoke matrix's forced drain", () => {
  it("is first heard of when the turn ends", (t) => {
    process.env[SMOKE_DRAIN_ENV] = "1";
    t.after(() => delete process.env[SMOKE_DRAIN_ENV]);
    const { paths, config } = s;
    const fire = (event: string) => {
      const input = { event, category: "other", cwd: s.tmp } as never;
      return runManagedHookPipeline({ harness: "claude", leaseId: lease.lease_id, input, paths, config, store });
    };
    s.account("claude:a");

    for (const event of ["SessionStart", "PreToolUse", "PostToolUse"]) {
      assert.doesNotMatch(JSON.stringify(fire(event)), /is draining/, event);
    }
    assert.match(fire("Stop").continueWith!, /record a handoff/);
  });
});

describe("a child given more work", () => {
  it("counts as unfinished again", () => {
    const child = lease.lease_id;
    withAgentsStore(s.paths, (agents) =>
      agents.upsertSpawn({
        spawn_id: "s1",
        root_lease_id: "parent",
        parent_lease_id: "parent",
        child_lease_id: child,
        spawn_seq: 1,
        terminal_backend: "hooks_only",
      }),
    );
    const steps = [
      [child, "parent", "result", true],
      ["grandchild", child, "result", true],
      ["parent", child, "context", false],
      [child, "parent", "result", true],
    ] as const;
    steps.forEach(([from, to, kind, reported], i) => {
      withAgentsStore(s.paths, (agents) => agents.insertMessage(mail(from, to, "x", { kind, created_at_ms: 1000 + i })));
      assert.equal(hasReported(s.paths, child), reported, `after step ${i + 1}`);
    });
  });
});

describe("pickRequestedMove", () => {
  const candidate = (account_id: string, eligible: boolean) =>
    ({ account_id, cli: "claude", eligible }) as never;
  const current = { account_id: "claude:a", cli: "claude" } as never;
  const pick = (list: never[], held = new Map<string, number>()) =>
    pickRequestedMove(list, current, held)?.account_id;

  it("takes another free account, else stays on this one", () => {
    assert.equal(pick([candidate("claude:a", true), candidate("claude:b", true)]), "claude:b");
    assert.equal(pick([candidate("claude:a", false), candidate("claude:b", false)]), "claude:a");
    assert.equal(
      pick([candidate("claude:a", true), candidate("claude:b", true)], new Map([["claude:b", Date.now() + 60_000]])),
      "claude:a",
    );
  });
});
