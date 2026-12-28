import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAnthropicUsageBody } from "../src/collectors/claude.js";
import type { CollectorRunResult } from "../src/collectors/types.js";
import { applyAutoDiscoveryToAccount } from "../src/collectors/auto-discovery.js";
import { recordOverageTurnUsd } from "../src/overage/ledger.js";
import { type Sandbox, sandbox } from "./helpers.js";

const probed = (account_id: string, more: Partial<CollectorRunResult>): CollectorRunResult => ({
  account_id,
  ok: true,
  status: "ok",
  latency_ms: 40,
  error_msg: null,
  extra_usage_enabled: true,
  discovered_windows: [],
  readings: [],
  ...more,
});

describe("Scheduler Engine (FsStateStore + Auto-Discovery + Cache TTL Stickiness)", () => {
  it("auto-discovers Claude Fable sub-window and extra_usage overage protection on probe", () => {
    const { account, config } = sandbox();
    const work = account("claude:work");
    assert.equal(work.included_only, false);
    const resets_at = "2026-12-09T00:00:00Z";
    const parsed = parseAnthropicUsageBody(
      {
        five_hour: { utilization: 22.5, resets_at: "2026-12-04T05:00:00Z" },
        seven_day: { utilization: 31.0, resets_at },
        seven_day_fable: { utilization: 40.0, resets_at },
        seven_day_sonnet: null,
        extra_usage: { is_enabled: true, utilization: 0 },
      },
      work,
    );
    const { changed } = applyAutoDiscoveryToAccount({
      account: work,
      probeResult: probed(work.id, {
        extra_usage_enabled: parsed.extraUsageEnabled,
        discovered_windows: parsed.discovered,
        readings: parsed.readings,
      }),
      defaults: config.defaults,
    });
    assert.equal(changed, true);
    assert.equal(work.included_only, true, "extra usage is on, so only included quota may be used");
    assert.ok(work.windows.some((w) => w.id === "7d-fable"));
    assert.ok(work.windows.every((w) => w.hard_limit === 0.9));
    assert.deepEqual(work.models.max?.windows, ["5h", "7d", "7d-fable"]);
  });

  it("does not clobber included_only=false during auto-discovery when max_overage_usd is configured", () => {
    const { account, config } = sandbox();
    const work = account("claude:work", { max_overage_usd: 200 });
    const probeResult = probed(work.id, {});
    assert.equal(applyAutoDiscoveryToAccount({ account: work, probeResult, defaults: config.defaults }).changed, false);
    assert.equal(work.included_only, false);
  });

  it("skips discovered windows nobody has used, and keeps Gemini models off agy's third-party ones", () => {
    const { account, config } = sandbox();
    const agy = account("agy:a");
    agy.models.low!.model = "claude-x";
    const found = (id: string, more: object = {}) => ({ id, duration_hours: 5, utilization: 0, resets_at_ms: null, ...more });
    const discover = (...discovered_windows: object[]) =>
      applyAutoDiscoveryToAccount({
        account: agy,
        probeResult: probed(agy.id, { extra_usage_enabled: false, discovered_windows: discovered_windows as never }),
        defaults: config.defaults,
      });
    const first = discover(found("idle"), found("gemini-5h"), found("3p-5h", { always_register: true }), found("3p-weekly", { utilization: 0.1 }));
    assert.deepEqual(first, {
      changed: true,
      notes: ['discovered window "3p-5h" (5h)', 'discovered window "3p-weekly" (5h)'],
    });
    assert.deepEqual(agy.windows.map((w) => w.id), ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
    assert.deepEqual(agy.models.high!.windows, ["gemini-5h", "gemini-weekly"]);
    assert.equal(agy.models.low!.windows, undefined);
    assert.deepEqual(discover(found("idle")), { changed: false, notes: [] });
  });

  it("applies warm prompt-cache stickiness within 5m TTL and drops it to 0 once cache expires", () => {
    const s = sandbox();
    s.account("claude:work", { included_only: true });
    s.account("claude:personal");
    const now = Date.parse("2026-12-03T12:00:00Z");
    // Personal resets sooner, so it wins unless work's cache is warm.
    s.quota("claude:work", { "5h": [0.4, 3], "7d": [0.25, 84] }, { now, ageMs: 10_000 });
    s.quota("claude:personal", { "5h": [0.4, 2], "7d": [0.25, 84] }, { now, ageMs: 10_000 });

    const lease = s.lease("claude:work", { worktree_path: "/repo/a", now_ms: now - 60_000 });
    s.store.recordOptimisticTurnOnLease({
      lease_id: lease.lease_id,
      window_ids: ["5h", "7d"],
      delta_utilization: 0.002,
      est_tokens: 75_000,
      now_ms: now - 30_000,
    });
    const pickAt = (nowMs: number) => s.pick({ cli: "claude", tier: "high", worktreePath: "/repo/a", nowMs });

    const hot = pickAt(now).chosen;
    assert.equal(hot?.account_id, "claude:work");
    assert.ok((hot?.cache_stickiness_bonus ?? 0) > 0.15);

    const cold = pickAt(now + 360_000);
    assert.equal(cold.chosen?.account_id, "claude:personal");
    assert.equal(cold.candidates.find((c) => c.account_id === "claude:work")?.cache_stickiness_bonus, 0);
  });

  it("enforces 7d pace corridors, fails closed on stale included_only accounts, and routes low/medium/max tiers with local overflow", () => {
    const s = sandbox();
    s.account("claude:work", { included_only: true });
    s.account("opencode:studio");
    const now = Date.now();
    s.quota("opencode:studio", { __health__: [0, null] }, { now });

    // Work has no reading, so it is closed: medium overflows to the local model, max refuses to downgrade.
    const medium = s.pick({ tier: "medium", nowMs: now });
    assert.equal(medium.chosen?.account_id, "opencode:studio");
    assert.equal(medium.used_overflow, true);
    assert.equal(s.pick({ tier: "max", nowMs: now }).chosen, null);

    // With a healthy reading medium goes to the cloud, and low still stays local.
    s.quota("claude:work", { "5h": [0.15, 4], "7d": [0.1, 100] }, { now });
    assert.equal(s.pick({ tier: "medium", nowMs: now }).chosen?.account_id, "claude:work");
    assert.equal(s.pick({ tier: "low", nowMs: now }).chosen?.account_id, "opencode:studio");
  });

  it("passes over an account that is full, off, out of budget or unreachable", () => {
    const rows: [string, (s: Sandbox) => void][] = [
      ["at max_concurrency", (s) => (s.account("claude:a", { max_concurrency: 1 }), s.lease("claude:a"))],
      ["disabled", (s) => s.account("claude:a", { enabled: false })],
      ["server down", (s) => (s.account("opencode:a"), s.quota("opencode:a", { __health__: [0, null] }, { status: "unreachable" }))],
      [
        "paid budget spent",
        (s) => {
          s.account("claude:a", { max_overage_usd: 10 });
          s.quota("claude:a", { "5h": [1, 2], "7d": [0.4, 80] });
          recordOverageTurnUsd({ paths: s.paths, accountId: "claude:a", messageId: "m", usd: 10 });
        },
      ],
    ];
    for (const [name, arrange] of rows) {
      const s = sandbox();
      s.quota("claude:a", { "5h": [0.1, 2], "7d": [0.1, 80] });
      arrange(s);
      assert.equal(s.pick({ tier: "medium" }).chosen, null, name);
    }
  });
});
