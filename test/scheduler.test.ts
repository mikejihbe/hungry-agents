import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseAnthropicUsageBody } from "../src/collectors/claude.js";
import {
  applyAutoDiscoveryToAccount,
  buildDefaultAccountSpec,
} from "../src/config/mutate.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import { selectAccount } from "../src/scheduler/engine.js";
import { FsStateStore } from "../src/state/fs-store.js";

function withTempStore(fn: (store: FsStateStore) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "ha-sched-"));
  try {
    const paths = resolveHungryPaths(
      {
        HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
        HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
        HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
      },
      "darwin",
      tmp,
    );
    fn(new FsStateStore(paths));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("Scheduler Engine (FsStateStore + Auto-Discovery + Cache TTL Stickiness)", () => {
  it("auto-discovers Claude Fable sub-window and extra_usage overage protection on probe (Feature #1)", () => {
    const cfg = createEmptyConfig();
    const acct = buildDefaultAccountSpec({
      cli: "claude",
      name: "work",
      defaults: cfg.defaults,
    });
    assert.equal(acct.id, "claude:work");
    assert.equal(acct.overage_capable, false);

    const parsed = parseAnthropicUsageBody(
      {
        five_hour: { utilization: 22.5, resets_at: "2026-12-04T05:00:00Z" },
        seven_day: { utilization: 31.0, resets_at: "2026-12-09T00:00:00Z" },
        seven_day_fable: { utilization: 40.0, resets_at: "2026-12-09T00:00:00Z" },
        seven_day_sonnet: null,
        extra_usage: { is_enabled: true, utilization: 0 },
      },
      acct,
    );

    const disc = applyAutoDiscoveryToAccount({
      account: acct,
      probeResult: {
        account_id: acct.id,
        ok: true,
        status: "ok",
        latency_ms: 40,
        error_msg: null,
        extra_usage_enabled: parsed.extraUsageEnabled,
        discovered_windows: parsed.discovered,
        readings: parsed.readings,
      },
      defaults: cfg.defaults,
    });

    assert.equal(disc.changed, true);
    assert.equal(acct.overage_capable, true); // auto-detected extra_usage.is_enabled!
    assert.ok(acct.windows.some((w) => w.id === "7d-fable"));
    assert.ok(acct.windows.every((w) => w.hard_limit === 0.90));
    assert.deepEqual(acct.models.max?.windows, ["5h", "7d", "7d-fable"]);
  });

  it("applies warm prompt-cache stickiness within 5m TTL and drops it to 0 once cache expires (Feature #3)", () => {
    withTempStore((store) => {
      const cfg = createEmptyConfig();
      const work = buildDefaultAccountSpec({
        cli: "claude",
        name: "work",
        overageCapable: true,
        defaults: cfg.defaults,
        paths: store.paths,
      });
      const personal = buildDefaultAccountSpec({
        cli: "claude",
        name: "personal",
        defaults: cfg.defaults,
        paths: store.paths,
      });
      cfg.accounts.push(work, personal);

      const now = Date.parse("2026-12-03T12:00:00Z");
      const midWeek = now + 84 * 3600_000;

      // Personal resets slightly sooner (2h vs 3h), so without warm cache `claude:personal` wins
      store.recordAccountQuotes("claude:work", [
        {
          account_id: "claude:work",
          window_id: "5h",
          probed_at_ms: now - 10_000,
          utilization: 0.40,
          resets_at_ms: now + 3 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
        {
          account_id: "claude:work",
          window_id: "7d",
          probed_at_ms: now - 10_000,
          utilization: 0.25,
          resets_at_ms: midWeek,
          status: "ok",
          latency_ms: 10,
        },
      ]);
      store.recordAccountQuotes("claude:personal", [
        {
          account_id: "claude:personal",
          window_id: "5h",
          probed_at_ms: now - 10_000,
          utilization: 0.40,
          resets_at_ms: now + 2 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
        {
          account_id: "claude:personal",
          window_id: "7d",
          probed_at_ms: now - 10_000,
          utilization: 0.25,
          resets_at_ms: midWeek,
          status: "ok",
          latency_ms: 10,
        },
      ]);

      // Create a hot 75k-token session on `claude:work` active 30 seconds ago in /repo/a
      const lease = store.createLease({
        account_id: "claude:work",
        cli: "claude",
        tier: "high",
        pid: process.pid,
        worktree_path: "/repo/a",
        grace_remaining: 4,
        now_ms: now - 60_000,
      });
      store.recordOptimisticTurnOnLease({
        lease_id: lease.lease_id,
        window_ids: ["5h", "7d"],
        delta_utilization: 0.002,
        est_tokens: 75_000,
        now_ms: now - 30_000,
      });

      // 1. At `now` (30s idle < 300s TTL): warm 75k cache keeps /repo/a on `claude:work`!
      const hotPick = selectAccount(cfg, store, {
        cli: "claude",
        tier: "high",
        worktreePath: "/repo/a",
        nowMs: now,
      });
      assert.equal(hotPick.chosen?.account_id, "claude:work");
      assert.ok((hotPick.chosen?.cache_stickiness_bonus ?? 0) > 0.15);

      // 2. 6 minutes later (`now + 360s` > 300s cache TTL): prompt cache is cold -> switches to faster-expiring `claude:personal`!
      const coldPick = selectAccount(cfg, store, {
        cli: "claude",
        tier: "high",
        worktreePath: "/repo/a",
        nowMs: now + 360_000,
      });
      assert.equal(coldPick.chosen?.account_id, "claude:personal");
      const workCold = coldPick.candidates.find(
        (c) => c.account_id === "claude:work",
      )!;
      assert.equal(workCold.cache_stickiness_bonus, 0);
    });
  });

  it("enforces 7d pace corridors, fails closed on stale overage_capable accounts, and routes low/medium/max tiers with local overflow", () => {
    withTempStore((store) => {
      const cfg = createEmptyConfig();
      const claudeWork = buildDefaultAccountSpec({
        cli: "claude",
        name: "work",
        overageCapable: true,
        defaults: cfg.defaults,
        paths: store.paths,
      });
      const studio = buildDefaultAccountSpec({
        cli: "opencode",
        name: "studio",
        baseUrl: "http://mac-studio.local:11435",
        defaults: cfg.defaults,
        paths: store.paths,
      });
      cfg.accounts.push(claudeWork, studio);

      const now = Date.now();
      store.recordSnapshot({
        account_id: "opencode:studio",
        window_id: "__health__",
        probed_at_ms: now,
        utilization: 0,
        resets_at_ms: null,
        status: "ok",
        latency_ms: 4,
      });

      // Before probing claude:work, `overage_capable` fails closed -> `medium` overflows to `opencode:studio`, while `max` refuses downgrade!
      const medOverflow = selectAccount(cfg, store, {
        tier: "medium",
        nowMs: now,
      });
      assert.equal(medOverflow.chosen?.account_id, "opencode:studio");
      assert.equal(medOverflow.used_overflow, true);

      const maxBlocked = selectAccount(cfg, store, { tier: "max", nowMs: now });
      assert.equal(maxBlocked.chosen, null);

      // Once claude:work is probed healthy, `medium` prefers cloud primary while `low` still prefers `opencode:studio` primary!
      store.recordAccountQuotes("claude:work", [
        {
          account_id: "claude:work",
          window_id: "5h",
          probed_at_ms: now,
          utilization: 0.15,
          resets_at_ms: now + 4 * 3600_000,
          status: "ok",
          latency_ms: 15,
        },
        {
          account_id: "claude:work",
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.10,
          resets_at_ms: now + 100 * 3600_000,
          status: "ok",
          latency_ms: 15,
        },
      ]);

      assert.equal(
        selectAccount(cfg, store, { tier: "medium", nowMs: now }).chosen
          ?.account_id,
        "claude:work",
      );
      assert.equal(
        selectAccount(cfg, store, { tier: "low", nowMs: now }).chosen
          ?.account_id,
        "opencode:studio",
      );
    });
  });
});
