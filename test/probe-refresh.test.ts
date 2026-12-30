import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  accountNeedsRoutingProbeRefresh,
  ensureFreshProbesForRouting,
  probeInBackgroundIfStale,
} from "../src/scheduler/probe-refresh.js";
import { probeStampPath } from "../src/scheduler/probe-stamp.js";
import { sandbox } from "./helpers.js";

describe("probe refresh before routing", () => {
  it("flags stale probes on included_only and soft-cap accounts alike", () => {
    const s = sandbox();
    const { defaults } = s.config;
    const ageMs = (defaults.max_probe_staleness_sec + 60) * 1000;
    const strict = s.account("claude:work", { included_only: true });
    s.quota(strict.id, { "5h": [0.1, 1], "7d": [0.1, 24] }, { ageMs });
    const soft = s.account("grok:work");
    s.quota(soft.id, { "7d": [0.5, 24] }, { ageMs });
    for (const account of [strict, soft]) {
      assert.equal(accountNeedsRoutingProbeRefresh(account, defaults, s.store, Date.now()), true, account.id);
    }
  });

  it("does not ask again within five minutes, even after a failed check", async () => {
    const s = sandbox();
    const { id } = s.account("claude:work");
    // No reading at all, as after a check that failed outright.
    writeFileSync(probeStampPath(s.paths, id), "");
    assert.deepEqual(await ensureFreshProbesForRouting(s.config, s.store, s.paths, { maxAgeSec: 300 }), {
      refreshed: [],
      failed: [],
    });
  });
});

describe("refreshing several accounts", () => {
  it("probes every stale one and reports each outcome in account order", async () => {
    const s = sandbox();
    // Nothing listens on port 9, so both checks fail without leaving the machine.
    const down = { collector: "local-http" as const, windows: [], collector_options: { base_url: "http://127.0.0.1:9" } };
    s.account("opencode:a", down);
    s.account("opencode:b", down);
    assert.deepEqual(await ensureFreshProbesForRouting(s.config, s.store, s.paths), {
      refreshed: [],
      failed: ["opencode:a", "opencode:b"],
    });
  });
});

describe("background refresh of a working session", () => {
  for (const [what, { used = 0.1, weekly = 0.1, estimate = 0, ageMin, interval = 600 }, refreshes] of [
    ["leaves a 9 minute old reading", { ageMin: 9 }, false],
    ["replaces an 11 minute old reading", { ageMin: 11 }, true],
    ["keeps to 10 minutes at exactly 75%", { used: 0.75, ageMin: 4 }, false],
    ["replaces a 4 minute old reading above 75%", { used: 0.76, ageMin: 4 }, true],
    ["leaves a 2 minute old reading above 75%", { used: 0.76, ageMin: 2 }, false],
    ["counts every window of the account", { weekly: 0.8, ageMin: 4 }, true],
    ["counts the estimate", { used: 0.5, estimate: 0.3, ageMin: 4 }, true],
    ["keeps a longer interval the user chose", { interval: 1800, ageMin: 20 }, false],
    ["caps a longer interval above 75%", { used: 0.8, interval: 1800, ageMin: 4 }, true],
    ["keeps a shorter interval above 75%", { used: 0.8, interval: 90, ageMin: 2 }, true],
  ] as [string, { used?: number; weekly?: number; estimate?: number; ageMin: number; interval?: number }, boolean][]) {
    it(what, () => {
      const s = sandbox();
      const { id } = s.account("claude:work");
      s.config.defaults.probe_interval_sec = interval;
      const now = Date.now();
      s.quota(id, { "5h": [used, 3], "7d": [weekly, 100] }, { now, ageMs: ageMin * 60_000 });
      const { lease_id } = s.lease(id);
      s.store.recordOptimisticTurnOnLease({ lease_id, window_ids: ["5h"], delta_utilization: estimate, now_ms: now - 1000 });
      // No such program, so what it starts ends at once and asks no provider.
      const refresh = () => probeInBackgroundIfStale(s.config, s.store, lease_id, join(s.tmp, "none.mjs"), now);
      assert.equal(refresh(), refreshes);
      assert.equal(refresh(), false, "one refresh at a time");
    });
  }
});
