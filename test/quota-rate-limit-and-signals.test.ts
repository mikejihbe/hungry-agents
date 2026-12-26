import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { probeAndRecordAccounts } from "../src/collectors/index.js";
import {
  computeRateLimitCooldownMs,
  parseRetryAfterMs,
} from "../src/collectors/rate-limit.js";
import { renderStatusReport } from "../src/cli/status-view.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import { evaluateAccountQuota } from "../src/scheduler/account-quota-view.js";
import { selectAccount } from "../src/scheduler/engine.js";
import { StoreEvaluationContext } from "../src/scheduler/evaluation-context.js";
import { evaluateHookEvent } from "../src/scheduler/fuse-engine.js";
import {
  accountNeedsRoutingProbeRefresh,
  probeInBackgroundIfStale,
} from "../src/scheduler/probe-refresh.js";
import { parseQuotaResetFromText } from "../src/scheduler/quota-signal.js";
import { isRotationDue, moveLease } from "../src/session/rotation.js";
import { ensureHarnessPluginArtifacts } from "../src/shims/harness-artifacts.js";
import { ensureGrokProfileHooks } from "../src/shims/profile-setup.js";
import { FsStateStore } from "../src/state/fs-store.js";

function withTempEnv<T>(
  fn: (
    paths: ReturnType<typeof resolveHungryPaths>,
    store: FsStateStore,
    tmp: string,
  ) => Promise<T> | T,
): Promise<T> | T {
  const tmp = mkdtempSync(join(tmpdir(), "ha-rl-quota-"));
  const paths = resolveHungryPaths(
    {
      HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
      HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
      HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    },
    "darwin",
    tmp,
  );
  const store = new FsStateStore(paths);
  let isAsync = false;
  try {
    const res = fn(paths, store, tmp);
    if (res && typeof (res as Promise<T>).then === "function") {
      isAsync = true;
      return (res as Promise<T>).finally(() => {
        rmSync(tmp, { recursive: true, force: true });
      });
    }
    return res;
  } finally {
    if (!isAsync) {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

describe("Rate-limit header parsing & backoff", () => {
  it("parses Retry-After seconds, HTTP dates, reset headers, and ignores retry-after: 0", () => {
    const now = Date.parse("2026-12-25T18:00:00Z");

    assert.equal(parseRetryAfterMs({ "retry-after": "180" }, now), 180_000);
    assert.equal(parseRetryAfterMs({ "retry-after-ms": "45000" }, now), 45_000);
    assert.equal(
      parseRetryAfterMs({ "retry-after": "Fri, 25 Dec 2026 18:10:00 GMT" }, now),
      600_000,
    );
    // Anthropic /api/oauth/usage often sends retry-after: 0; must fall through to reset or backoff.
    assert.equal(parseRetryAfterMs({ "retry-after": "0" }, now), null);
    assert.equal(
      parseRetryAfterMs(
        {
          "retry-after": "0",
          "anthropic-ratelimit-requests-reset": "2026-12-25T18:15:00Z",
        },
        now,
      ),
      900_000,
    );
    assert.equal(
      parseRetryAfterMs(
        { "x-ratelimit-reset": String(Math.floor((now + 240_000) / 1000)) },
        now,
      ),
      240_000,
    );

    assert.deepEqual(computeRateLimitCooldownMs(120_000, 1), {
      cooldownMs: 120_000,
      source: "header",
    });
    assert.deepEqual(computeRateLimitCooldownMs(null, 1), {
      cooldownMs: 300_000,
      source: "backoff",
    });
    assert.deepEqual(computeRateLimitCooldownMs(null, 2), {
      cooldownMs: 600_000,
      source: "backoff",
    });
    assert.deepEqual(computeRateLimitCooldownMs(null, 3), {
      cooldownMs: 1_200_000,
      source: "backoff",
    });
  });
});

describe("Non-destructive HTTP 429 probes, cooldown suppression, & fail-open estimation", () => {
  it("preserves prior state on HTTP 429, suppresses queries until Retry-After passes, and routes included_only past staleness cap", async () => {
    await withTempEnv(async (paths, store, tmp) => {
      let requestCount = 0;
      let mode: "ok" | "429" = "ok";
      const t0 = Date.parse("2026-12-25T18:00:00Z");
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        requestCount += 1;
        if (mode === "429") {
          return new Response(
            JSON.stringify({ error: { message: "Too many requests" } }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "900", // 15 minutes
              },
            },
          );
        }
        return new Response(
          JSON.stringify({
            five_hour: {
              utilization: 25,
              resets_at: new Date(t0 + 4 * 3_600_000).toISOString(),
            },
            seven_day: {
              utilization: 12,
              resets_at: new Date(t0 + 140 * 3_600_000).toISOString(),
            },
            extra_usage: { is_enabled: false, utilization: 0 },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }) as typeof globalThis.fetch;

      try {
        const cfg = createEmptyConfig();
        const acct = buildDefaultAccountSpec({
          cli: "claude",
          name: "personal",
          includedOnly: true,
          defaults: cfg.defaults,
          paths,
        });
        acct.collector_options.base_url = "https://usage-mock.anthropic.test";
        acct.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-test-token";
        cfg.accounts.push(acct);
        saveConfig(cfg, paths);

        // 1. Initial good probe at t0 records 25% (5h) and 12% (7d).
        const first = await probeAndRecordAccounts(
          cfg,
          store,
          paths,
          acct.id,
          { nowMs: t0 },
        );
        assert.equal(first.results[0]?.ok, true);
        assert.equal(requestCount, 1);

        // 2. Active lease executes turns after t0 (+4% optimistic burn).
        const lease = store.createLease({
          account_id: acct.id,
          cli: "claude",
          tier: "high",
          pid: process.pid,
          worktree_path: tmp,
          grace_remaining: 4,
          now_ms: t0 + 10_000,
        });
        store.recordOptimisticTurnOnLease({
          lease_id: lease.lease_id,
          window_ids: ["5h", "7d"],
          delta_utilization: 0.04,
          now_ms: t0 + 60_000,
        });

        // 3. At t0 + 12m (past max_probe_staleness_sec = 10m!), usage endpoint returns 429 with Retry-After: 900s (15m).
        mode = "429";
        const t429 = t0 + 12 * 60_000;
        const second = await probeAndRecordAccounts(
          cfg,
          store,
          paths,
          acct.id,
          { nowMs: t429 },
        );
        assert.equal(second.results[0]?.status, "rate_limited");
        assert.equal(requestCount, 2);

        // Stored window quotes were NOT overwritten!
        const q5h = store.getWindowQuote(acct.id, "5h");
        assert.equal(q5h?.status, "ok");
        assert.equal(q5h?.probed_at_ms, t0);
        assert.equal(q5h?.utilization, 0.25);

        // 4. Before Retry-After expires (t429 + 5m), neither probeAndRecordAccounts,
        // routing refresh, nor hook background probe queries the server again!
        const tDuringCooldown = t429 + 5 * 60_000;
        assert.equal(
          accountNeedsRoutingProbeRefresh(acct, cfg.defaults, store, tDuringCooldown),
          false,
        );
        assert.equal(
          probeInBackgroundIfStale(
            cfg,
            store,
            paths,
            lease.lease_id,
            resolve("dist/cli.mjs"),
            tDuringCooldown,
          ),
          false,
        );
        const skipped = await probeAndRecordAccounts(
          cfg,
          store,
          paths,
          acct.id,
          { nowMs: tDuringCooldown },
        );
        assert.equal(skipped.results[0]?.status, "rate_limited");
        assert.equal(requestCount, 2, "must not hit endpoint during Retry-After cooldown");

        // 5. Even though the last ok probe is now 17m old (> 10m included_only staleness cap),
        // routing assumes prior state (25%) + optimistic usage (+4% = 29%) instead of failing closed!
        const routed = selectAccount(cfg, store, {
          cli: "claude",
          tier: "high",
          nowMs: tDuringCooldown,
        });
        assert.equal(routed.chosen?.account_id, "claude:personal");
        const w5hEval = routed.chosen?.windows.find((w) => w.window_id === "5h");
        assert.ok(w5hEval);
        assert.ok(Math.abs(w5hEval.probed_utilization - 0.25) < 1e-6);
        assert.ok(Math.abs(w5hEval.optimistic_delta - 0.04) < 1e-6);
        assert.ok(Math.abs(w5hEval.effective_utilization - 0.29) < 1e-6);

        // Status renders actual bars & estimated % + rate-limit cooldown note instead of "—"
        const rendered = renderStatusReport(
          [
            {
              id: acct.id,
              cli: acct.cli,
              enabled: true,
              included_only: true,
              max_overage_usd: null,
              overage_attributed_usd: null,
              overage_period: null,
              active_leases: 1,
              max_concurrency: null,
              local_health: null,
              rate_limit_note:
                "usage probe throttled (HTTP 429) — estimating from prior state; next probe in 10m",
              tiers: ["max", "high", "medium", "low"],
              windows: routed.chosen!.windows,
            },
          ],
          { color: false, columns: 100 },
        );
        assert.match(rendered, /READY/);
        assert.match(rendered, /29\.0%/);
        assert.match(rendered, /\(\+4\.0%\)/);
        assert.match(rendered, /usage probe throttled \(HTTP 429\)/);
        assert.doesNotMatch(rendered, /RATE-LIM/);

        // 6. Once Retry-After passes (t429 + 16m > 15m), refresh resumes and clears rate_limit!
        mode = "ok";
        const tAfterCooldown = t429 + 16 * 60_000;
        assert.equal(
          accountNeedsRoutingProbeRefresh(acct, cfg.defaults, store, tAfterCooldown),
          true,
        );
        const recovered = await probeAndRecordAccounts(
          cfg,
          store,
          paths,
          acct.id,
          { nowMs: tAfterCooldown },
        );
        assert.equal(recovered.results[0]?.ok, true);
        assert.equal(requestCount, 3);
        assert.equal(store.getAccountQuotaFile(acct.id)?.rate_limit, null);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("recovers and estimates usage even when disk has no prior ok snapshot (first-probe 429 or legacy rate_limited file)", () => {
    withTempEnv((paths, store, tmp) => {
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "claude",
        name: "personal",
        includedOnly: true,
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(acct);

      const now = Date.parse("2026-12-25T18:00:00Z");
      const lease = store.createLease({
        account_id: acct.id,
        cli: "claude",
        tier: "high",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: now - 600_000,
      });
      store.recordOptimisticTurnOnLease({
        lease_id: lease.lease_id,
        window_ids: ["5h", "7d"],
        delta_utilization: 0.03,
        now_ms: now - 300_000,
      });

      // Legacy state where 5h & 7d were written as status="rate_limited" with utilization=0, resets_at_ms=null 57s ago
      store.recordAccountQuotes(acct.id, [
        {
          account_id: acct.id,
          window_id: "5h",
          probed_at_ms: now - 57_000,
          utilization: 0,
          resets_at_ms: null,
          status: "rate_limited",
          latency_ms: 50,
          error_msg: "Anthropic usage endpoint returned HTTP 429",
        },
        {
          account_id: acct.id,
          window_id: "7d",
          probed_at_ms: now - 57_000,
          utilization: 0,
          resets_at_ms: null,
          status: "rate_limited",
          latency_ms: 50,
          error_msg: "Anthropic usage endpoint returned HTTP 429",
        },
      ]);

      const routed = selectAccount(cfg, store, {
        cli: "claude",
        tier: "high",
        nowMs: now,
      });
      assert.equal(routed.chosen?.account_id, acct.id);
      assert.ok(
        Math.abs((routed.chosen?.windows[0]?.effective_utilization ?? 0) - 0.03) <
          1e-6,
      );
    });
  });

  it("attributes rotated lease turns to the account where each turn ran and drops pre-rollover turns", () => {
    withTempEnv((paths, store, tmp) => {
      const cfg = createEmptyConfig();
      const acctA = buildDefaultAccountSpec({
        cli: "claude",
        name: "a",
        includedOnly: true,
        defaults: cfg.defaults,
        paths,
      });
      const acctB = buildDefaultAccountSpec({
        cli: "claude",
        name: "b",
        includedOnly: true,
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(acctA, acctB);

      const t0 = Date.parse("2026-12-25T18:00:00Z");
      for (const id of [acctA.id, acctB.id]) {
        store.recordAccountQuotes(id, [
          {
            account_id: id,
            window_id: "5h",
            probed_at_ms: t0,
            utilization: 0.1,
            resets_at_ms: t0 + 3_600_000,
            status: "ok",
            latency_ms: 5,
          },
          {
            account_id: id,
            window_id: "7d",
            probed_at_ms: t0,
            utilization: 0.1,
            resets_at_ms: t0 + 100 * 3_600_000,
            status: "ok",
            latency_ms: 5,
          },
        ]);
      }

      const lease = store.createLease({
        account_id: acctA.id,
        cli: "claude",
        tier: "high",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: t0 + 1_000,
      });
      store.recordOptimisticTurnOnLease({
        lease_id: lease.lease_id,
        window_ids: ["5h", "7d"],
        delta_utilization: 0.05,
        now_ms: t0 + 10_000,
      });

      const pickB = selectAccount(cfg, store, {
        cli: "claude",
        tier: "high",
        nowMs: t0 + 20_000,
      }).candidates.find((c) => c.account_id === acctB.id)!;
      moveLease(store, lease.lease_id, pickB, 4);

      const ctx = new StoreEvaluationContext(store);
      const viewA = evaluateAccountQuota(acctA, cfg.defaults, ctx, t0 + 30_000);
      const viewB = evaluateAccountQuota(acctB, cfg.defaults, ctx, t0 + 30_000);
      assert.ok(Math.abs(viewA.windows[0]!.optimistic_delta - 0.05) < 1e-6);
      assert.equal(viewB.windows[0]!.optimistic_delta, 0);

      // After acctA's 5h window rolls over while rate-limited, pre-rollover turns no longer count against the new 5h window.
      store.recordAccountRateLimit(acctA.id, { now_ms: t0 + 3_700_000 });
      const ctxAfterRollover = new StoreEvaluationContext(store);
      const viewARolled = evaluateAccountQuota(
        acctA,
        cfg.defaults,
        ctxAfterRollover,
        t0 + 3_700_000,
      );
      const win5h = viewARolled.windows.find((w) => w.window_id === "5h")!;
      assert.equal(win5h.probed_utilization, 0);
      assert.equal(win5h.optimistic_delta, 0);
      assert.equal(win5h.eligible, true);
    });
  });
});

describe("Harness over-quota detection & quota state updates across claude, grok, agy, opencode", () => {
  it("parses relative, ISO, and wall-clock reset timestamps from quota error messages", () => {
    const now = Date.parse("2026-12-25T18:00:00Z");
    assert.equal(
      parseQuotaResetFromText("You've hit your 5-hour limit · resets in 2h 30m", now),
      now + (2 * 3600 + 30 * 60) * 1000,
    );
    assert.equal(
      parseQuotaResetFromText("Quota exceeded until 2026-12-25T21:15:00Z", now),
      Date.parse("2026-12-25T21:15:00Z"),
    );
    assert.equal(
      parseQuotaResetFromText("You've hit your limit · resets 8pm (UTC)", now),
      Date.parse("2026-12-25T20:00:00Z"),
    );
  });

  it("registers StopFailure hooks for claude and grok plugin artifacts", () => {
    withTempEnv((paths, _store, tmp) => {
      const arts = ensureHarnessPluginArtifacts(paths);
      const claudeHooks = resolve(arts.claudePluginDir, "hooks", "hooks.json");
      const grokCompat = resolve(arts.grokCompatConfigDir, "settings.json");
      const grokProfileHooks = ensureGrokProfileHooks(join(tmp, "grok-home"), join(tmp, "data"));

      for (const file of [claudeHooks, grokCompat, grokProfileHooks]) {
        const raw = spawnSync("cat", [file], { encoding: "utf8" }).stdout;
        const parsed = JSON.parse(raw) as { hooks?: Record<string, unknown> };
        assert.ok(parsed.hooks?.StopFailure, `${file} must declare StopFailure hook`);
      }
    });
  });

  it("updates stored quota to 100%, fuses lease for rotation, and blocks paid-overage routing across all 4 harnesses", () => {
    withTempEnv((paths, store, tmp) => {
      const cfg = createEmptyConfig();
      const claudeAcct = buildDefaultAccountSpec({
        cli: "claude",
        name: "personal",
        includedOnly: false,
        defaults: cfg.defaults,
        paths,
      });
      claudeAcct.max_overage_usd = 200;

      const grokAcct = buildDefaultAccountSpec({
        cli: "grok",
        name: "work",
        defaults: cfg.defaults,
        paths,
      });
      const agyAcct = buildDefaultAccountSpec({
        cli: "agy",
        name: "personal",
        defaults: cfg.defaults,
        paths,
      });
      const opencodeAcct = buildDefaultAccountSpec({
        cli: "opencode",
        name: "cloud",
        defaults: cfg.defaults,
        paths,
      });
      // Give opencodeAcct a metered window to verify window updates on metered opencode setups too.
      opencodeAcct.collector = "manual";
      opencodeAcct.windows = [
        {
          id: "5h",
          kind: "rolling",
          duration_hours: 5,
          target: 0.9,
          hard_limit: 0.9,
          pacing: "none",
          burst_allowance: 0,
        },
      ];

      cfg.accounts.push(claudeAcct, grokAcct, agyAcct, opencodeAcct);
      saveConfig(cfg, paths);

      const now = Date.now();
      for (const acct of cfg.accounts) {
        store.recordAccountQuotes(
          acct.id,
          acct.windows.map((w) => ({
            account_id: acct.id,
            window_id: w.id,
            probed_at_ms: now - 60_000,
            utilization: 0.2,
            resets_at_ms: now + 3 * 3_600_000,
            status: "ok" as const,
            latency_ms: 5,
          })),
        );
      }

      const hookMjs = resolve("dist/hook.mjs");
      const baseEnv = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
        HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
        HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
        HUNGRY_AGENTS_AGENTS_DB: join(
          paths.stateDir,
          "orchestration",
          "agents.sqlite",
        ),
      };

      // 1. Claude: StopFailure + transcript JSONL showing 7-day limit hit
      const claudeLease = store.createLease({
        account_id: claudeAcct.id,
        cli: "claude",
        tier: "high",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: now,
      });
      const transcript = join(tmp, "claude-session.jsonl");
      mkdirSync(tmp, { recursive: true });
      writeFileSync(
        transcript,
        JSON.stringify({
          type: "assistant",
          isApiErrorMessage: true,
          error: "rate_limit",
          message: {
            content: [
              {
                type: "text",
                text: "You've hit your 7-day limit · resets in 4h",
              },
            ],
          },
        }) + "\n",
        "utf8",
      );

      const claudeHook = spawnSync(
        process.execPath,
        [hookMjs, "--harness", "claude", "--event", "StopFailure"],
        {
          input: JSON.stringify({
            hook_event_name: "StopFailure",
            error: "rate_limit",
            transcript_path: transcript,
          }),
          encoding: "utf8",
          env: { ...baseEnv, HUNGRY_AGENTS_LEASE_ID: claudeLease.lease_id },
        },
      );
      assert.equal(claudeHook.status, 0, claudeHook.stderr);
      assert.equal(store.getWindowQuote(claudeAcct.id, "7d")?.utilization, 1);
      // 5h window was untouched because message specifically named 7-day limit
      assert.equal(store.getWindowQuote(claudeAcct.id, "5h")?.utilization, 0.2);
      const updatedClaudeLease = store.getLease(claudeLease.lease_id)!;
      assert.equal(updatedClaudeLease.state, "FUSED");
      assert.equal(isRotationDue(updatedClaudeLease, Date.now() + 4_000, "/nonexistent"), true);
      // Blocked from routing, even with max_overage_usd = 200!
      assert.equal(
        selectAccount(cfg, store, { cli: "claude", tier: "high" }).chosen,
        null,
      );

      // 2. Grok: StopFailure subprocess
      const grokLease = store.createLease({
        account_id: grokAcct.id,
        cli: "grok",
        tier: "high",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: now,
      });
      const grokHook = spawnSync(
        process.execPath,
        [hookMjs, "--harness", "grok", "--event", "StopFailure"],
        {
          input: JSON.stringify({
            hookEventName: "StopFailure",
            error: "billing_error",
            error_details: "Monthly spending cap reached",
          }),
          encoding: "utf8",
          env: { ...baseEnv, HUNGRY_AGENTS_LEASE_ID: grokLease.lease_id },
        },
      );
      assert.equal(grokHook.status, 0, grokHook.stderr);
      assert.equal(store.getWindowQuote(grokAcct.id, "7d")?.utilization, 1);
      assert.equal(store.getLease(grokLease.lease_id)?.state, "FUSED");

      // 3. Antigravity (agy): Stop with terminationReason="ERROR" & quota error text
      const agyLease = store.createLease({
        account_id: agyAcct.id,
        cli: "agy",
        tier: "high",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: now,
      });
      const agyHook = spawnSync(
        process.execPath,
        [hookMjs, "--harness", "agy", "--event", "Stop"],
        {
          input: JSON.stringify({
            hookEventName: "Stop",
            terminationReason: "ERROR",
            error: "RESOURCE_EXHAUSTED: You have exhausted your quota limit",
          }),
          encoding: "utf8",
          env: { ...baseEnv, HUNGRY_AGENTS_LEASE_ID: agyLease.lease_id },
        },
      );
      assert.equal(agyHook.status, 0, agyHook.stderr);
      assert.deepEqual(JSON.parse(agyHook.stdout.trim()), {});
      assert.equal(
        store.getWindowQuote(agyAcct.id, "gemini-5h")?.utilization,
        1,
      );
      assert.equal(store.getLease(agyLease.lease_id)?.state, "FUSED");

      // 4. OpenCode: Stop with session error
      const ocLease = store.createLease({
        account_id: opencodeAcct.id,
        cli: "opencode",
        tier: "medium",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: now,
      });
      const ocHook = spawnSync(
        process.execPath,
        [hookMjs, "--harness", "opencode", "--event", "Stop"],
        {
          input: JSON.stringify({
            sessionID: "ses_123",
            cwd: tmp,
            error: { name: "FreeUsageLimitError", message: "Usage limit reached" },
          }),
          encoding: "utf8",
          env: { ...baseEnv, HUNGRY_AGENTS_LEASE_ID: ocLease.lease_id },
        },
      );
      assert.equal(ocHook.status, 0, ocHook.stderr);
      assert.equal(store.getWindowQuote(opencodeAcct.id, "5h")?.utilization, 1);
      assert.equal(store.getLease(ocLease.lease_id)?.state, "FUSED");
    });
  });

  it("ignores transient RPM/TPM 429s, 529 overloaded, and already-recovered transcript errors", () => {
    withTempEnv((paths, store, tmp) => {
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "claude",
        name: "personal",
        includedOnly: true,
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(acct);

      const now = Date.now();
      store.recordAccountQuotes(acct.id, [
        {
          account_id: acct.id,
          window_id: "5h",
          probed_at_ms: now,
          utilization: 0.2,
          resets_at_ms: now + 3 * 3_600_000,
          status: "ok",
          latency_ms: 5,
        },
        {
          account_id: acct.id,
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.1,
          resets_at_ms: now + 100 * 3_600_000,
          status: "ok",
          latency_ms: 5,
        },
      ]);

      const lease = store.createLease({
        account_id: acct.id,
        cli: "claude",
        tier: "high",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
        now_ms: now,
      });

      // 1. Per-minute token rate limit should NOT cap 5h/7d quota!
      const rpmVerdict = evaluateHookEvent(
        cfg,
        store,
        {
          event: "StopFailure",
          leaseId: lease.lease_id,
          cwd: tmp,
          failureError: "rate_limit",
          failureDetails: "429 Too Many Requests: input tokens per minute (ITPM) exceeded",
        },
        paths,
        now + 100,
      );
      assert.equal(rpmVerdict.leaseState, "ACTIVE");
      assert.equal(store.getWindowQuote(acct.id, "5h")?.utilization, 0.2);

      // 2. Server overloaded (529) should NOT cap quota!
      const overloadVerdict = evaluateHookEvent(
        cfg,
        store,
        {
          event: "StopFailure",
          leaseId: lease.lease_id,
          cwd: tmp,
          failureError: "overloaded",
          failureDetails: "Anthropic API overloaded (529)",
        },
        paths,
        now + 200,
      );
      assert.equal(overloadVerdict.leaseState, "ACTIVE");

      // 3. Old quota error in transcript followed by a normal assistant turn should NOT trigger on Stop!
      const recoveredTranscript = join(tmp, "recovered.jsonl");
      writeFileSync(
        recoveredTranscript,
        [
          JSON.stringify({
            type: "assistant",
            isApiErrorMessage: true,
            error: "rate_limit",
            message: { content: [{ type: "text", text: "You've hit your limit" }] },
          }),
          JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "Back online and done!" }] },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const stopVerdict = evaluateHookEvent(
        cfg,
        store,
        {
          event: "Stop",
          leaseId: lease.lease_id,
          cwd: tmp,
          transcriptPath: recoveredTranscript,
        },
        paths,
        now + 300,
      );
      assert.equal(stopVerdict.leaseState, "ACTIVE");
      assert.equal(store.getWindowQuote(acct.id, "5h")?.utilization, 0.2);
    });
  });
});
