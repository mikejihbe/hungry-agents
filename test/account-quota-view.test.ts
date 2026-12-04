import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import { evaluateAccountQuota } from "../src/scheduler/account-quota-view.js";
import { StoreEvaluationContext } from "../src/scheduler/evaluation-context.js";
import { FsStateStore } from "../src/state/fs-store.js";

describe("AccountQuotaView", () => {
  it("reuses one lease scan across multiple windows on the same account", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-aqv-"));
    try {
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
          HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
          HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
        },
        "darwin",
        tmp,
      );
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "claude",
        name: "work",
        defaults: cfg.defaults,
        paths,
      });
      const store = new FsStateStore(paths);
      const now = Date.parse("2026-12-04T12:00:00Z");
      store.recordAccountQuotes("claude:work", [
        {
          account_id: "claude:work",
          window_id: "5h",
          probed_at_ms: now,
          utilization: 1.0,
          resets_at_ms: now + 2 * 3600_000,
          status: "ok",
          latency_ms: 1,
        },
        {
          account_id: "claude:work",
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.5,
          resets_at_ms: now + 80 * 3600_000,
          status: "ok",
          latency_ms: 1,
        },
      ]);
      store.createLease({
        account_id: "claude:work",
        cli: "claude",
        tier: "medium",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: now,
      });

      const ctx = new StoreEvaluationContext(store);
      let diskLeaseListings = 0;
      const origList = store.listAllLeases.bind(store);
      store.listAllLeases = () => {
        diskLeaseListings += 1;
        return origList();
      };

      const view = evaluateAccountQuota(acct, cfg.defaults, ctx, now);
      assert.equal(view.windows.length, 2);
      assert.equal(diskLeaseListings, 1);
      assert.equal(view.inOverageSpendState, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});