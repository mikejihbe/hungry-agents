import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import { HookHarness, renderHookOutcome } from "../src/hooks/adapters.js";
import { openAgentsStore } from "../src/orchestration/db.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { hasReported, isRotationDue, pickRequestedMove } from "../src/session/rotation.js";
import { resolveHungryPaths } from "../src/paths.js";
import { FsStateStore } from "../src/state/fs-store.js";
import { LeaseRecord } from "../src/types.js";

let tmp: string;
let store: FsStateStore;
let lease: LeaseRecord;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ha-handoff-"));
  store = new FsStateStore(
    resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: join(tmp, "state") }, process.platform, tmp),
  );
  lease = store.createLease({
    account_id: "claude:a",
    cli: "claude",
    tier: "medium",
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 4,
  });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const due = () => {
  const current = store.getLease(lease.lease_id)!;
  return isRotationDue(current, Date.now() + 10_000, store.handoffFilePath(lease.lease_id));
};
const set = (change: Partial<LeaseRecord>) =>
  store.updateLease(lease.lease_id, (l) => Object.assign(l, change));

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

  it("tells claude to keep going at Stop when there is something to say", () => {
    const out = renderHookOutcome(
      "claude",
      { event: "Stop" } as never,
      { allow: true, continueWith: "hand off" } as never,
    );
    assert.deepEqual(JSON.parse(out.stdout), { decision: "block", reason: "hand off" });
  });
});

/** What each harness's Stop reply must say to keep the agent going. */
const KEEP_GOING: Record<HookHarness, string> = {
  claude: "block",
  grok: "block",
  agy: "continue",
  opencode: "",
};

for (const harness of Object.keys(KEEP_GOING) as HookHarness[]) {
  describe(`handoff at Stop: ${harness}`, () => {
    const stop = () => {
      const paths = resolveHungryPaths(
        { HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"), HUNGRY_AGENTS_DATA_DIR: join(tmp, "data") },
        process.platform,
        tmp,
      );
      const config = createEmptyConfig();
      const account = buildDefaultAccountSpec({ cli: harness, name: "a", defaults: config.defaults, paths });
      config.accounts.push(account);
      set({ account_id: account.id, cli: harness });
      const input = { event: "Stop", category: "other", cwd: tmp } as never;
      const verdict = runManagedHookPipeline({ harness, leaseId: lease.lease_id, input, paths, config, store });
      return { paths, verdict, out: renderHookOutcome(harness, input, verdict).stdout };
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
      const paths = resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: join(tmp, "state") }, process.platform, tmp);
      const agents = openAgentsStore(paths);
      agents.insertMessage({
        root_lease_id: "parent",
        from_lease_id: lease.lease_id,
        to_lease_id: "parent",
        kind: "result",
        deliver: "hook",
        body: "done",
      });
      agents.close();
      assert.doesNotMatch(stop().verdict.continueWith ?? "", /record a handoff/);
    });

    it("tells an unfinished child it may report instead", () => {
      set({ state: "DRAINING", parent_lease_id: "parent" });
      assert.match(stop().verdict.continueWith!, /post the result to your parent/);
    });
  });
}

describe("a child given more work", () => {
  it("counts as unfinished again", () => {
    const paths = resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: join(tmp, "state") }, process.platform, tmp);
    const agents = openAgentsStore(paths);
    agents.upsertSpawn({
      spawn_id: "s1",
      root_lease_id: "parent",
      parent_lease_id: "parent",
      child_lease_id: lease.lease_id,
      spawn_seq: 1,
      terminal_backend: "hooks_only",
      backend_handle_json: null,
      tail_log_path: null,
    } as never);
    const send = (from: string, to: string, kind: "result" | "context", at: number) =>
      agents.insertMessage({
        root_lease_id: "parent",
        from_lease_id: from,
        to_lease_id: to,
        kind,
        deliver: "hook",
        body: "x",
        created_at_ms: at,
      });
    send(lease.lease_id, "parent", "result", 1000);
    assert.equal(hasReported(paths, lease.lease_id), true);
    send("grandchild", lease.lease_id, "result", 2000);
    assert.equal(hasReported(paths, lease.lease_id), true);
    send("parent", lease.lease_id, "context", 3000);
    assert.equal(hasReported(paths, lease.lease_id), false);
    send(lease.lease_id, "parent", "result", 4000);
    assert.equal(hasReported(paths, lease.lease_id), true);
    agents.close();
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
