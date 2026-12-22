import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { extractClaudeCredentials } from "../src/collectors/claude.js";
import { renderStatusReport, StatusAccountRow } from "../src/cli/status-view.js";
import { formatAge, stripAnsi, supportsColor } from "../src/cli/terminal.js";
import {
  applyAutoDiscoveryToAccount,
  buildDefaultAccountSpec,
} from "../src/config/mutate.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import { evaluateAccountQuota } from "../src/scheduler/account-quota-view.js";
import { StoreEvaluationContext } from "../src/scheduler/evaluation-context.js";
import { FsStateStore } from "../src/state/fs-store.js";

function withTempEnv(
  fn: (paths: ReturnType<typeof resolveHungryPaths>, store: FsStateStore) => void,
): void {
  const tmp = mkdtempSync(join(tmpdir(), "ha-status-ux-"));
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
    fn(paths, new FsStateStore(paths));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("Clear quota error reasons & auth diagnostics", () => {
  it("reports auth errors clearly without blaming included_only", () => {
    withTempEnv((paths, store) => {
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "claude",
        name: "personal",
        includedOnly: true,
        defaults: cfg.defaults,
        paths,
      });
      const now = Date.parse("2026-12-21T22:00:00Z");
      store.recordAccountQuotes(acct.id, [
        {
          account_id: acct.id,
          window_id: "5h",
          probed_at_ms: now - 36_000,
          utilization: 0,
          resets_at_ms: null,
          status: "auth_err",
          latency_ms: 80,
          error_msg: "Anthropic usage endpoint returned HTTP 401",
        },
        {
          account_id: acct.id,
          window_id: "7d",
          probed_at_ms: now - 36_000,
          utilization: 0,
          resets_at_ms: null,
          status: "auth_err",
          latency_ms: 80,
          error_msg: "Anthropic usage endpoint returned HTTP 401",
        },
      ]);

      const view = evaluateAccountQuota(
        acct,
        cfg.defaults,
        new StoreEvaluationContext(store),
        now,
      );
      assert.equal(view.probeFailClosed, true);
      for (const w of view.windows) {
        assert.equal(w.eligible, false);
        assert.ok(w.disqualify_reason);
        assert.doesNotMatch(w.disqualify_reason, /fail-closed on included_only/i);
        assert.match(w.disqualify_reason, /^auth error:/);
        assert.match(w.disqualify_reason, /HTTP 401/);
        assert.match(w.disqualify_reason, /hungry-agents login claude:personal/);
      }
    });
  });

  it("preserves error details on soft-cap probe failures", () => {
    withTempEnv((paths, store) => {
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "grok",
        name: "work",
        includedOnly: false,
        defaults: cfg.defaults,
        paths,
      });
      const now = Date.parse("2026-12-21T22:00:00Z");
      store.recordAccountQuotes(acct.id, [
        {
          account_id: acct.id,
          window_id: "7d",
          probed_at_ms: now - 120_000,
          utilization: 0,
          resets_at_ms: null,
          status: "parse_err",
          latency_ms: 50,
          error_msg: "unexpected billing payload shape",
        },
      ]);

      const view = evaluateAccountQuota(
        acct,
        cfg.defaults,
        new StoreEvaluationContext(store),
        now,
      );
      assert.equal(view.windows[0]?.eligible, false);
      assert.equal(
        view.windows[0]?.disqualify_reason,
        "probe parse error: unexpected billing payload shape",
      );
    });
  });

  it("explains staleness clearly with human-readable durations on included_only accounts", () => {
    withTempEnv((paths, store) => {
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "claude",
        name: "strict",
        includedOnly: true,
        defaults: cfg.defaults,
        paths,
      });
      const now = Date.parse("2026-12-21T22:00:00Z");
      store.recordAccountQuotes(acct.id, [
        {
          account_id: acct.id,
          window_id: "5h",
          probed_at_ms: now - 7200_000, // 2h ago
          utilization: 0.2,
          resets_at_ms: now + 3 * 3600_000,
          status: "ok",
          latency_ms: 30,
        },
      ]);

      const view = evaluateAccountQuota(
        acct,
        cfg.defaults,
        new StoreEvaluationContext(store),
        now,
        ["5h"],
      );
      assert.equal(view.windows[0]?.eligible, false);
      assert.match(view.windows[0]?.disqualify_reason ?? "", /stale probe \(2h old; max 10m for included-only\)/);
    });
  });

  it("does not clobber included_only=false during auto-discovery when max_overage_usd is configured", () => {
    const cfg = createEmptyConfig();
    const acct = buildDefaultAccountSpec({
      cli: "claude",
      name: "work",
      includedOnly: false,
      defaults: cfg.defaults,
    });
    acct.max_overage_usd = 200;

    const disc = applyAutoDiscoveryToAccount({
      account: acct,
      probeResult: {
        account_id: acct.id,
        ok: true,
        status: "ok",
        latency_ms: 40,
        error_msg: null,
        extra_usage_enabled: true,
        discovered_windows: [],
        readings: [],
      },
      defaults: cfg.defaults,
    });
    assert.equal(acct.included_only, false);
    assert.equal(disc.changed, false);
  });

  it("extracts Claude OAuth token and normalizes expiresAt (ms and seconds)", () => {
    const msCred = extractClaudeCredentials(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-test",
          expiresAt: 1766380000000,
        },
      }),
    );
    assert.deepEqual(msCred, {
      token: "sk-ant-oat01-test",
      expiresAtMs: 1766380000000,
    });

    const secCred = extractClaudeCredentials(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-sec",
          expiresAt: 1766380000,
        },
      }),
    );
    assert.deepEqual(secCred, {
      token: "sk-ant-oat01-sec",
      expiresAtMs: 1766380000000,
    });
  });
});

describe("Rich terminal status rendering", () => {
  it("formats ages into human-readable durations", () => {
    assert.equal(formatAge(null), "never");
    assert.equal(formatAge(36), "36s ago");
    assert.equal(formatAge(125), "2m ago");
    assert.equal(formatAge(5400), "1.5h ago");
    assert.equal(formatAge(1_485_073), "17d ago");
  });

  it("respects NO_COLOR, FORCE_COLOR, and --no-color", () => {
    assert.equal(
      supportsColor({ stream: { isTTY: true }, env: { NO_COLOR: "1" } }),
      false,
    );
    assert.equal(
      supportsColor({ stream: { isTTY: false }, env: { FORCE_COLOR: "1" } }),
      true,
    );
    assert.equal(
      supportsColor({
        stream: { isTTY: true },
        env: { FORCE_COLOR: "1" },
        noColorFlag: true,
      }),
      false,
    );
  });

  it("deduplicates identical window errors, renders bars, and hides ANSI when color=false", () => {
    const rows: StatusAccountRow[] = [
      {
        id: "claude:personal",
        cli: "claude",
        enabled: true,
        included_only: true,
        max_overage_usd: null,
        overage_attributed_usd: null,
        overage_period: null,
        active_leases: 0,
        max_concurrency: null,
        local_health: null,
        tiers: ["max", "high", "medium", "low"],
        windows: [
          {
            window_id: "5h",
            probed_utilization: 0,
            optimistic_delta: 0,
            effective_utilization: 0,
            corridor_ceiling: 0.9,
            hard_limit: 0.9,
            target: 0.9,
            resets_at_ms: Date.parse("2026-12-22T03:00:00Z"),
            remaining_hours: 5,
            elapsed_fraction: 0,
            probe_age_sec: 36,
            probe_status: "auth_err",
            eligible: false,
            disqualify_reason:
              'auth error: Claude OAuth token expired (HTTP 401) — run "hungry-agents login claude:personal"',
          },
          {
            window_id: "7d",
            probed_utilization: 0,
            optimistic_delta: 0,
            effective_utilization: 0,
            corridor_ceiling: 0.15,
            hard_limit: 0.9,
            target: 0.9,
            resets_at_ms: Date.parse("2026-12-28T22:00:00Z"),
            remaining_hours: 168,
            elapsed_fraction: 0,
            probe_age_sec: 36,
            probe_status: "auth_err",
            eligible: false,
            disqualify_reason:
              'auth error: Claude OAuth token expired (HTTP 401) — run "hungry-agents login claude:personal"',
          },
        ],
      },
      {
        id: "agy:personal",
        cli: "agy",
        enabled: true,
        tags: ["personal"],
        included_only: false,
        max_overage_usd: null,
        overage_attributed_usd: null,
        overage_period: null,
        active_leases: 1,
        max_concurrency: null,
        local_health: null,
        tiers: ["max", "high", "medium", "low"],
        windows: [
          {
            window_id: "gemini-5h",
            probed_utilization: 0.42,
            optimistic_delta: 0.03,
            effective_utilization: 0.45,
            corridor_ceiling: 0.92,
            hard_limit: 0.92,
            target: 0.9,
            resets_at_ms: Date.parse("2026-12-22T01:12:00Z"),
            remaining_hours: 3.2,
            elapsed_fraction: 0.36,
            probe_age_sec: 120,
            probe_status: "ok",
            eligible: true,
          },
        ],
      },
    ];

    const plain = renderStatusReport(rows, { color: false, columns: 100 });
    assert.equal(plain, stripAnsi(plain), "plain output must have no ANSI codes");
    assert.match(plain, /1 ready · 1 held \(1 auth\) · 1 active lease/);
    assert.match(plain, /AUTH/);
    assert.match(plain, /READY/);
    assert.match(plain, /#personal/);
    assert.match(plain, /45\.0%/);
    assert.match(plain, /\(\+3\.0%\)/);

    // Identical reason on 5h and 7d is deduplicated to a single line
    const matches = plain.match(/Claude OAuth token expired/g) ?? [];
    assert.equal(matches.length, 1);

    // Colored output contains ANSI codes and strips back to the exact same plain text
    const colored = renderStatusReport(rows, { color: true, columns: 100 });
    assert.notEqual(colored, plain);
    assert.equal(stripAnsi(colored), plain);

    // Auth account header, broken window track, and auth error line are colored red
    assert.match(colored, /\x1b\[1;91mclaude:personal\x1b\[0m/);
    assert.match(colored, /\x1b\[1;91mAUTH\x1b\[0m/);
    assert.match(colored, /\x1b\[1;91mauth error:\x1b\[0m\x1b\[91m Claude OAuth token expired/);
    assert.match(colored, /\x1b\[2;31m·{20}\x1b\[0m/);
    // Ready account badge and bar are colored green
    assert.match(colored, /\x1b\[1;92mREADY\x1b\[0m/);
    assert.match(colored, /\x1b\[92m█\x1b\[0m/);
    // Summary highlights auth count in red
    assert.match(colored, /\x1b\[1;91m1 auth\x1b\[0m/);
  });

  it("styles auth error lines red even on a partial account and supports --color", () => {
    const rows: StatusAccountRow[] = [
      {
        id: "claude:partial",
        cli: "claude",
        enabled: true,
        included_only: true,
        max_overage_usd: null,
        overage_attributed_usd: null,
        overage_period: null,
        active_leases: 0,
        max_concurrency: null,
        local_health: null,
        tiers: ["high"],
        windows: [
          {
            window_id: "5h",
            probed_utilization: 0.2,
            optimistic_delta: 0,
            effective_utilization: 0.2,
            corridor_ceiling: 0.9,
            hard_limit: 0.9,
            target: 0.9,
            resets_at_ms: Date.parse("2026-12-22T03:00:00Z"),
            remaining_hours: 4,
            elapsed_fraction: 0.2,
            probe_age_sec: 10,
            probe_status: "ok",
            eligible: true,
          },
          {
            window_id: "7d",
            probed_utilization: 0,
            optimistic_delta: 0,
            effective_utilization: 0,
            corridor_ceiling: 0.2,
            hard_limit: 0.9,
            target: 0.9,
            resets_at_ms: Date.parse("2026-12-28T22:00:00Z"),
            remaining_hours: 160,
            elapsed_fraction: 0.05,
            probe_age_sec: 10,
            probe_status: "auth_err",
            eligible: false,
            disqualify_reason: 'auth error: HTTP 401 — run "hungry-agents login claude:partial"',
          },
        ],
      },
    ];
    const colored = renderStatusReport(rows, { color: true, columns: 100 });
    assert.match(colored, /\x1b\[1;93mPARTIAL\x1b\[0m/);
    assert.match(colored, /\x1b\[91m↳\x1b\[0m \x1b\[1;91m7d:\x1b\[0m\x1b\[91m auth error: HTTP 401/);
    assert.equal(
      supportsColor({ stream: { isTTY: false }, env: {}, colorFlag: true }),
      true,
    );
  });

  it("runs `hungry-agents status --cached` cleanly without SQLite ExperimentalWarning", () => {
    withTempEnv((paths, store) => {
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "agy",
        name: "personal",
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(acct);
      saveConfig(cfg, paths);

      const now = Date.now();
      store.recordAccountQuotes(acct.id, [
        {
          account_id: acct.id,
          window_id: "gemini-5h",
          probed_at_ms: now - 30_000,
          utilization: 0.25,
          resets_at_ms: now + 4 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
        {
          account_id: acct.id,
          window_id: "gemini-weekly",
          probed_at_ms: now - 30_000,
          utilization: 0.1,
          resets_at_ms: now + 150 * 3600_000,
          status: "ok",
          latency_ms: 10,
        },
      ]);

      const cliMjs = resolve("dist/cli.mjs");
      const res = spawnSync(process.execPath, [cliMjs, "status", "--cached", "--no-color"], {
        encoding: "utf8",
        env: {
          ...process.env,
          HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
          HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
          HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.doesNotMatch(res.stderr, /ExperimentalWarning: SQLite/);
      assert.match(res.stdout, /1 ready/);
      assert.match(res.stdout, /agy:personal/);
      assert.match(res.stdout, /25\.0%/);
    });
  });
});
