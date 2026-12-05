import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractGrokBillingMetrics } from "../src/collectors/grok.js";

describe("extractGrokBillingMetrics", () => {
  it("reads the newer nested credits config (creditUsagePercent)", () => {
    const metrics = extractGrokBillingMetrics({
      config: {
        creditUsagePercent: 42.5,
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-12-01T00:00:00+00:00",
          end: "2026-12-08T00:00:00+00:00",
        },
        onDemandCap: { val: 0 },
        onDemandUsed: { val: 0 },
        isUnifiedBillingUser: true,
      },
      subscription_tier: "SuperGrok",
    });
    assert.equal(metrics.usedFraction, 0.425);
    assert.equal(metrics.resetsAtMs, Date.parse("2026-12-08T00:00:00+00:00"));
  });

  it("falls back to the deprecated monthlyLimit/used cents pair", () => {
    const metrics = extractGrokBillingMetrics({
      config: {
        monthlyLimit: { val: 15000 },
        used: { val: 3750 },
        billingPeriodEnd: "2027-01-01T00:00:00+00:00",
      },
    });
    assert.equal(metrics.usedFraction, 0.25);
    assert.equal(metrics.resetsAtMs, Date.parse("2027-01-01T00:00:00+00:00"));
  });

  it("falls back to the on-demand spend ratio", () => {
    const metrics = extractGrokBillingMetrics({
      config: {
        onDemandCap: { val: 20000 },
        onDemandUsed: { val: 5000 },
        billingPeriodEnd: "2026-12-31T00:00:00+00:00",
      },
    });
    assert.equal(metrics.usedFraction, 0.25);
  });

  it("reads the older flat payload (usage.totalUsed / monthlyLimit)", () => {
    const metrics = extractGrokBillingMetrics({
      billingCycle: {
        billingPeriodStart: "2026-05-01T00:00:00Z",
        billingPeriodEnd: "2026-06-01T00:00:00Z",
      },
      monthlyLimit: { val: 99900 },
      onDemandCap: { val: 0 },
      usage: {
        includedUsed: { val: 12345 },
        onDemandUsed: { val: 0 },
        totalUsed: { val: 12345 },
      },
    });
    assert.equal(metrics.usedFraction, 12345 / 99900);
    assert.equal(metrics.resetsAtMs, Date.parse("2026-06-01T00:00:00Z"));
  });

  it("still supports the legacy generic usage.primary shape", () => {
    const metrics = extractGrokBillingMetrics({
      usage: {
        primary: {
          usedPercent: 60,
          resetsAt: "2026-12-10T00:00:00Z",
        },
      },
    });
    assert.equal(metrics.usedFraction, 0.6);
    assert.equal(metrics.resetsAtMs, Date.parse("2026-12-10T00:00:00Z"));
  });

  it("reports unknown usage for the real free-tier payload", () => {
    // Exact shape returned by grok 1.0.100 for a Free-tier account.
    const metrics = extractGrokBillingMetrics({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-12-01T00:00:00+00:00",
          end: "2026-12-08T00:00:00+00:00",
        },
        onDemandCap: { val: 0 },
        onDemandUsed: { val: 0 },
        prepaidBalance: { val: 0 },
        isUnifiedBillingUser: true,
        billingPeriodStart: "2026-12-01T00:00:00+00:00",
        billingPeriodEnd: "2026-12-08T00:00:00+00:00",
      },
      subscription_tier: "Free",
    });
    assert.equal(metrics.usedFraction, null);
  });

  it("clamps out-of-range percents", () => {
    const metrics = extractGrokBillingMetrics({
      config: { creditUsagePercent: 137.5 },
    });
    assert.equal(metrics.usedFraction, 1);
  });
});