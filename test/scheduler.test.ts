import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfigFromTomlString, generateStarterConfigToml } from "../src/config/schema.js";
import { StateStore } from "../src/db/store.js";
import { resolveHungryPaths } from "../src/paths.js";
import { selectAccount } from "../src/scheduler/engine.js";

const TEST_PATHS = resolveHungryPaths(
  {
    HUNGRY_AGENTS_CONFIG_DIR: "/tmp/ha-test-cfg",
    HUNGRY_AGENTS_DATA_DIR: "/tmp/ha-test-data",
    HUNGRY_AGENTS_STATE_DIR: "/tmp/ha-test-state",
  },
  "darwin",
  "/tmp/ha-home",
);

describe("Scheduler Engine (3C Pace Corridors + EDF + 5B Tier Routing)", () => {
  it("disqualifies early-week usage exceeding 7d pace corridor even when 5h window is 0%", () => {
    const config = loadConfigFromTomlString(generateStarterConfigToml(), TEST_PATHS);
    const store = new StateStore(":memory:");
    const now = Date.parse("2026-12-03T12:00:00Z");

    // Day 0.5 of 7-day window (elapsed ~7.1%): corridor = 0.90 * 0.0714 + 0.15 = ~21.4%
    const reset7d = now + 156 * 3600 * 1000; // 12h elapsed out of 168h
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "5h",
      probed_at_ms: now - 30_000,
      utilization: 0.0,
      resets_at_ms: now + 5 * 3600 * 1000,
      status: "ok",
      latency_ms: 50,
    });
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "7d",
      probed_at_ms: now - 30_000,
      utilization: 0.30, // 30% > 21.4% corridor ceiling!
      resets_at_ms: reset7d,
      status: "ok",
      latency_ms: 50,
    });

    const res = selectAccount(config, store, {
      cli: "claude",
      tier: "high",
      nowMs: now,
    });
    const workEval = res.candidates.find((c) => c.account_id === "claude-work")!;
    assert.equal(workEval.eligible, false);
    assert.match(workEval.disqualify_reason ?? "", /pace corridor/);
    store.close();
  });

  it("prefers the account whose 5h window expires soonest (EDF velocity)", () => {
    const config = loadConfigFromTomlString(generateStarterConfigToml(), TEST_PATHS);
    const store = new StateStore(":memory:");
    const now = Date.parse("2026-12-03T12:00:00Z");
    const midWeekReset = now + 84 * 3600 * 1000; // 50% elapsed -> corridor = 0.45 + 0.15 = 0.60

    // claude-work: 40% used on 5h, resets in 4.5 hours (headroom 0.50 on 5h, 0.35 on 7d -> 0.35 / 4.5h = 0.077/h)
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "5h",
      probed_at_ms: now - 10_000,
      utilization: 0.40,
      resets_at_ms: now + 4.5 * 3600 * 1000,
      status: "ok",
      latency_ms: 40,
    });
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "7d",
      probed_at_ms: now - 10_000,
      utilization: 0.25,
      resets_at_ms: midWeekReset,
      status: "ok",
      latency_ms: 40,
    });

    // claude-personal: 40% used on 5h, resets in 0.5 hours! (0.35 / 0.5h = 0.70/h -> expires much sooner!)
    store.recordSnapshot({
      account_id: "claude-personal",
      window_id: "5h",
      probed_at_ms: now - 10_000,
      utilization: 0.40,
      resets_at_ms: now + 0.5 * 3600 * 1000,
      status: "ok",
      latency_ms: 40,
    });
    store.recordSnapshot({
      account_id: "claude-personal",
      window_id: "7d",
      probed_at_ms: now - 10_000,
      utilization: 0.25,
      resets_at_ms: midWeekReset,
      status: "ok",
      latency_ms: 40,
    });

    const res = selectAccount(config, store, {
      cli: "claude",
      tier: "medium",
      nowMs: now,
    });
    assert.equal(res.chosen?.account_id, "claude-personal");
    store.close();
  });

  it("fails closed on stale telemetry for overage_capable accounts while keeping non-overage accounts eligible", () => {
    const config = loadConfigFromTomlString(generateStarterConfigToml(), TEST_PATHS);
    const store = new StateStore(":memory:");
    const now = Date.parse("2026-12-03T12:00:00Z");
    const staleProbeTime = now - 900 * 1000; // 15m old (> max_probe_staleness_sec = 600s)

    for (const id of ["claude-work", "claude-personal"]) {
      store.recordSnapshot({
        account_id: id,
        window_id: "5h",
        probed_at_ms: staleProbeTime,
        utilization: 0.10,
        resets_at_ms: now + 4 * 3600 * 1000,
        status: "ok",
        latency_ms: 30,
      });
      store.recordSnapshot({
        account_id: id,
        window_id: "7d",
        probed_at_ms: staleProbeTime,
        utilization: 0.10,
        resets_at_ms: now + 80 * 3600 * 1000,
        status: "ok",
        latency_ms: 30,
      });
    }

    const res = selectAccount(config, store, {
      cli: "claude",
      tier: "high",
      nowMs: now,
    });

    const work = res.candidates.find((c) => c.account_id === "claude-work")!;
    const personal = res.candidates.find((c) => c.account_id === "claude-personal")!;
    assert.equal(work.eligible, false);
    assert.match(work.disqualify_reason ?? "", /stale probe/);
    assert.equal(personal.eligible, true);
    assert.equal(res.chosen?.account_id, "claude-personal");
    store.close();
  });

  it("accumulates optimistic turn burn between polls and reconciles once a newer probe lands", () => {
    const config = loadConfigFromTomlString(generateStarterConfigToml(), TEST_PATHS);
    const store = new StateStore(":memory:");
    const t0 = 1_700_000_000_000;

    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "5h",
      probed_at_ms: t0,
      utilization: 0.88,
      resets_at_ms: t0 + 3 * 3600 * 1000,
      status: "ok",
      latency_ms: 20,
    });
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "7d",
      probed_at_ms: t0,
      utilization: 0.20,
      resets_at_ms: t0 + 50 * 3600 * 1000,
      status: "ok",
      latency_ms: 20,
    });

    // Optimistic turn at t0 + 10s adds +3% -> 91% >= 90% hard_limit -> ineligible!
    store.recordOptimisticTurn({
      lease_id: "lease-1",
      account_id: "claude-work",
      window_ids: ["5h", "7d"],
      tier: "max",
      delta_utilization: 0.03,
      now_ms: t0 + 10_000,
    });

    const mid = selectAccount(config, store, {
      cli: "claude",
      tier: "max",
      nowMs: t0 + 15_000,
    });
    const workMid = mid.candidates.find((c) => c.account_id === "claude-work")!;
    assert.equal(workMid.eligible, false);
    assert.match(workMid.disqualify_reason ?? "", /91\.0% >= hard_limit 90\.0%/);

    // Authoritative probe at t0 + 30s reports actual server usage is only 88.5% -> reconciles t0+10s optimistic entry!
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "5h",
      probed_at_ms: t0 + 30_000,
      utilization: 0.885,
      resets_at_ms: t0 + 3 * 3600 * 1000,
      status: "ok",
      latency_ms: 20,
    });
    assert.equal(store.getOptimisticDelta("claude-work", "5h"), 0);

    const after = selectAccount(config, store, {
      cli: "claude",
      tier: "max",
      nowMs: t0 + 35_000,
    });
    assert.equal(after.chosen?.account_id, "claude-work");
    store.close();
  });

  it("routes low tier to Mac Studio primary, overflows medium to Mac Studio when cloud is full, and never downgrades max to local", () => {
    const config = loadConfigFromTomlString(generateStarterConfigToml(), TEST_PATHS);
    const store = new StateStore(":memory:");
    const now = Date.now();

    // Mark Mac Studio oMLX healthy
    store.recordSnapshot({
      account_id: "mac-studio-opencode",
      window_id: "__health__",
      probed_at_ms: now,
      utilization: 0,
      resets_at_ms: null,
      status: "ok",
      latency_ms: 5,
    });

    // Mark Antigravity healthy (including epoch-0 untouched bucket edge case!)
    store.recordSnapshot({
      account_id: "agy-personal",
      window_id: "gemini-5h",
      probed_at_ms: now,
      utilization: 0,
      resets_at_ms: null, // epoch-0 untouched rolling bucket
      status: "ok",
      latency_ms: 10,
    });
    store.recordSnapshot({
      account_id: "agy-personal",
      window_id: "gemini-weekly",
      probed_at_ms: now,
      utilization: 0.10,
      resets_at_ms: now + 80 * 3600 * 1000,
      status: "ok",
      latency_ms: 10,
    });

    // 1. `low` tier picks mac-studio-opencode (primary) EVEN when cloud is healthy!
    const lowPick = selectAccount(config, store, { tier: "low", nowMs: now });
    assert.equal(lowPick.chosen?.account_id, "mac-studio-opencode");
    assert.equal(lowPick.used_overflow, false);

    // 2. `medium` tier picks cloud primary (agy-personal) while healthy
    const medPick1 = selectAccount(config, store, { tier: "medium", nowMs: now });
    assert.equal(medPick1.chosen?.account_id, "agy-personal");
    assert.equal(medPick1.used_overflow, false);

    // 3. Exhaust agy-personal to 93% -> `medium` overflows to mac-studio-opencode, while `max` refuses local downgrade!
    store.recordSnapshot({
      account_id: "agy-personal",
      window_id: "gemini-5h",
      probed_at_ms: now + 1000,
      utilization: 0.93,
      resets_at_ms: now + 4 * 3600 * 1000,
      status: "ok",
      latency_ms: 10,
    });

    const medPick2 = selectAccount(config, store, {
      tier: "medium",
      nowMs: now + 2000,
    });
    assert.equal(medPick2.chosen?.account_id, "mac-studio-opencode");
    assert.equal(medPick2.used_overflow, true);

    const maxPick = selectAccount(config, store, {
      tier: "max",
      nowMs: now + 2000,
    });
    assert.equal(maxPick.chosen, null);
    store.close();
  });
});
