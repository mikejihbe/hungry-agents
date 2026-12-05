import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractCursorUsageMetrics } from "../src/collectors/cursor.js";
import { upstreamBinaryName } from "../src/shims/resolve-binary.js";

describe("extractCursorUsageMetrics", () => {
  it("parses the real GetCurrentPeriodUsage payload", () => {
    // Shape captured live from api2.cursor.sh DashboardService.
    const metrics = extractCursorUsageMetrics({
      billingCycleStart: "1794845793000",
      billingCycleEnd: "1797437793000",
      planUsage: {
        totalSpend: 99985,
        includedSpend: 2000,
        bonusSpend: 97985,
        limit: 2000,
        autoPercentUsed: 75.93809523809524,
        apiPercentUsed: 100,
        totalPercentUsed: 79.988,
      },
      spendLimitUsage: { totalSpend: 178315, limitType: "team" },
      displayThreshold: 200,
      enabled: true,
      displayMessage: "You've hit your usage limit",
    });
    assert.ok(metrics.usedFraction !== null);
    assert.equal(metrics.usedFraction, 0.79988);
    assert.equal(metrics.resetsAtMs, 1797437793000);
  });

  it("falls back to includedSpend/limit when no percent is present", () => {
    const metrics = extractCursorUsageMetrics({
      planUsage: { includedSpend: 5000, limit: 20000, totalSpend: 9000 },
    });
    assert.equal(metrics.usedFraction, 0.25);
    assert.equal(metrics.resetsAtMs, null);
  });

  it("falls back to totalSpend/limit when includedSpend is absent", () => {
    const metrics = extractCursorUsageMetrics({
      planUsage: { totalSpend: 7500, limit: 15000 },
    });
    assert.equal(metrics.usedFraction, 0.5);
  });

  it("accepts epoch seconds and clamps out-of-range values", () => {
    const metrics = extractCursorUsageMetrics({
      billingCycleEnd: "1797437793",
      planUsage: { totalPercentUsed: 140 },
    });
    assert.equal(metrics.resetsAtMs, 1797437793000);
    assert.equal(metrics.usedFraction, 1);
  });

  it("reports unknown usage for payloads without planUsage figures", () => {
    const metrics = extractCursorUsageMetrics({ enabled: true });
    assert.equal(metrics.usedFraction, null);
  });
});

describe("upstreamBinaryName", () => {
  it("maps cursor to the cursor-agent CLI and passes others through", () => {
    assert.equal(upstreamBinaryName("cursor"), "cursor-agent");
    assert.equal(upstreamBinaryName("claude"), "claude");
    assert.equal(upstreamBinaryName("grok"), "grok");
    assert.equal(upstreamBinaryName("agy"), "agy");
    assert.equal(upstreamBinaryName("opencode"), "opencode");
  });
});