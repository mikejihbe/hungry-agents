import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { accountNeedsRoutingProbeRefresh, ensureFreshProbesForRouting } from "../src/scheduler/probe-refresh.js";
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
