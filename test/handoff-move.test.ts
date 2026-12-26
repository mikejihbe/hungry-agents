import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import { renderHookOutcome } from "../src/hooks/adapters.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { isRotationDue } from "../src/session/rotation.js";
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
    assert.match(moved.next, /moves this session/);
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

  it("sends an agent stopping while draining back once to hand off", () => {
    const paths = resolveHungryPaths(
      { HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"), HUNGRY_AGENTS_DATA_DIR: join(tmp, "data") },
      process.platform,
      tmp,
    );
    const config = createEmptyConfig();
    const account = buildDefaultAccountSpec({ cli: "claude", name: "a", defaults: config.defaults, paths });
    config.accounts.push(account);
    set({ state: "DRAINING" });
    const stop = () =>
      runManagedHookPipeline({
        harness: "claude",
        leaseId: lease.lease_id,
        input: { event: "Stop", category: "other", cwd: tmp } as never,
        paths,
        config,
        store,
      }).continueWith;
    assert.match(stop()!, /record a handoff/);
    assert.equal(stop(), undefined);
  });
});
