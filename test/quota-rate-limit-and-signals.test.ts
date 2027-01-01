import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it, mock } from "node:test";
import { probeAndRecordAccounts } from "../src/collectors/index.js";
import { computeRateLimitCooldownMs, parseRetryAfterMs } from "../src/state/rate-limit.js";
import { evaluateHookEvent } from "../src/scheduler/rollover-engine.js";
import { accountNeedsRoutingProbeRefresh, probeInBackgroundIfStale } from "../src/scheduler/probe-refresh.js";
import { detectHarnessQuotaExhaustion, parseQuotaResetFromText } from "../src/scheduler/quota-signal.js";
import { buildLeaseBudgetView } from "../src/session/lease-budget-view.js";
import { isRotationDue, moveLease } from "../src/session/rotation.js";
import { ensureHarnessPluginArtifacts, HARNESS_FOOTPRINT } from "../src/launch/harness-footprint.js";
import { ensureGrokProfileHooks } from "../src/launch/profile-setup.js";
import { HOUR, sandbox, writeJsonLines } from "./helpers.js";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-25T18:00:00Z");

function near(actual: number | undefined, expected: number) {
  assert.ok(Math.abs((actual ?? NaN) - expected) < 1e-6, `${actual} is not ${expected}`);
}

const apiError = (text: string) => ({
  type: "assistant",
  isApiErrorMessage: true,
  error: "rate_limit",
  message: { content: [{ type: "text", text }] },
});

describe("Rate-limit header parsing & backoff", () => {
  it("parses Retry-After seconds, HTTP dates, reset headers, and ignores retry-after: 0", () => {
    const cases: Array<[Record<string, string>, number | null]> = [
      [{ "retry-after": "180" }, 180_000],
      [{ "retry-after-ms": "45000" }, 45_000],
      [{ "retry-after": "Fri, 25 Dec 2026 18:10:00 GMT" }, 600_000],
      // Anthropic's usage endpoint often sends 0, which must fall through to the reset or the backoff.
      [{ "retry-after": "0" }, null],
      [{ "retry-after": "0", "anthropic-ratelimit-requests-reset": "2026-12-25T18:15:00Z" }, 900_000],
      [{ "x-ratelimit-reset": String((T0 + 240_000) / 1000) }, 240_000],
      [{ "ratelimit-reset": String(T0 + 240_000) }, 240_000],
      [{ "ratelimit-reset": "240" }, 240_000],
      [{ "Anthropic-RateLimit-Unified-Reset": "2026-12-25T18:04:00Z" }, 240_000],
      // Unusable or past: on to the next header.
      [{ "retry-after-ms": "soon", "retry-after": "1.5" }, 5_000],
      [{ "retry-after": "Fri, 25 Dec 2026 17:00:00 GMT", "ratelimit-reset": "9999999" }, 24 * HOUR],
      [{ "x-ratelimit-reset": String(T0 - 1), "ratelimit-reset": "60" }, 60_000],
      [{ "x-ratelimit-reset": String(T0 / 1000 - 1), "ratelimit-reset": "0" }, null],
      [{ "x-ratelimit-reset": "2026-12-25T17:00:00Z", "ratelimit-reset": "later" }, null],
    ];
    for (const [headers, expected] of cases) {
      assert.equal(parseRetryAfterMs(headers, T0), expected, JSON.stringify(headers));
    }
  });

  it("waits as long as the server says, or doubles from five minutes", () => {
    assert.deepEqual(computeRateLimitCooldownMs(120_000, 1), { cooldownMs: 120_000, source: "header" });
    for (const [strikes, cooldownMs] of [[1, 300_000], [2, 600_000], [3, 1_200_000]] as const) {
      assert.deepEqual(computeRateLimitCooldownMs(null, strikes), { cooldownMs, source: "backoff" });
    }
  });
});

describe("Non-destructive HTTP 429 probes, cooldown suppression, & fail-open estimation", () => {
  it("preserves prior state on HTTP 429, suppresses queries until Retry-After passes, and routes included_only past staleness cap", async () => {
    const s = sandbox();
    let throttled = false;
    const resetsIn = (hours: number) => new Date(T0 + hours * HOUR).toISOString();
    const endpoint = mock.method(globalThis, "fetch", async () =>
      throttled
        ? Response.json({ error: { message: "Too many requests" } }, { status: 429, headers: { "Retry-After": "900" } })
        : Response.json({
            five_hour: { utilization: 25, resets_at: resetsIn(4) },
            seven_day: { utilization: 12, resets_at: resetsIn(140) },
            extra_usage: { is_enabled: false, utilization: 0 },
          }),
    );
    const account = s.account("claude:personal", { included_only: true });
    account.collector_options.base_url = "https://usage-mock.anthropic.test";
    account.env["CLAUDE_CODE_OAUTH_TOKEN"] = "sk-ant-oat01-test-token";
    s.save();
    const probe = async (nowMs: number) =>
      (await probeAndRecordAccounts(s.config, s.store, s.paths, account.id, { nowMs })).results[0];
    const needsRefresh = (now: number) => accountNeedsRoutingProbeRefresh(account, s.config.defaults, s.store, now);

    try {
      assert.equal((await probe(T0))?.ok, true);
      const lease = s.lease(account.id, { now_ms: T0 + 10_000 });
      s.store.recordOptimisticTurnOnLease({
        lease_id: lease.lease_id,
        window_ids: ["5h", "7d"],
        delta_utilization: 0.04,
        now_ms: T0 + MINUTE,
      });

      // Twelve minutes on, past the ten-minute staleness cap, the endpoint throttles us for fifteen.
      throttled = true;
      const t429 = T0 + 12 * MINUTE;
      assert.equal((await probe(t429))?.status, "rate_limited");
      assert.equal(endpoint.mock.callCount(), 2);
      const kept = s.store.getWindowQuote(account.id, "5h");
      assert.deepEqual([kept?.status, kept?.probed_at_ms, kept?.utilization], ["ok", T0, 0.25]);

      // Until then nothing asks again: not routing, not a hook, not an explicit probe.
      const cooling = t429 + 5 * MINUTE;
      assert.equal(needsRefresh(cooling), false);
      assert.equal(
        probeInBackgroundIfStale(s.config, s.store, lease.lease_id, resolve("dist/cli.mjs"), cooling),
        false,
      );
      assert.equal((await probe(cooling))?.status, "rate_limited");
      assert.equal(endpoint.mock.callCount(), 2, "must not hit endpoint during Retry-After cooldown");

      // Routing goes on with the last reading plus our own use since, instead of failing closed.
      const { chosen } = s.pick({ cli: "claude", tier: "high", nowMs: cooling });
      assert.equal(chosen?.account_id, account.id);
      const window = chosen?.windows.find((w) => w.window_id === "5h");
      near(window?.probed_utilization, 0.25);
      near(window?.optimistic_delta, 0.04);
      near(window?.effective_utilization, 0.29);

      throttled = false;
      const after = t429 + 16 * MINUTE;
      assert.equal(needsRefresh(after), true);
      assert.equal((await probe(after))?.ok, true);
      assert.equal(endpoint.mock.callCount(), 3);
      assert.equal(s.store.getAccountQuotaFile(account.id)?.rate_limit, null);
    } finally {
      endpoint.mock.restore();
    }
  });

  it("recovers and estimates usage even when disk has no prior ok snapshot (first-probe 429 or legacy rate_limited file)", () => {
    const s = sandbox();
    const account = s.account("claude:personal", { included_only: true });
    const lease = s.lease(account.id, { now_ms: T0 - 10 * MINUTE });
    s.store.recordOptimisticTurnOnLease({
      lease_id: lease.lease_id,
      window_ids: ["5h", "7d"],
      delta_utilization: 0.03,
      now_ms: T0 - 5 * MINUTE,
    });
    s.quota(account.id, { "5h": [0, null], "7d": [0, null] }, { now: T0, ageMs: 57_000, status: "rate_limited" });

    const { chosen } = s.pick({ cli: "claude", tier: "high", nowMs: T0 });
    assert.equal(chosen?.account_id, account.id);
    near(chosen?.windows[0]?.effective_utilization, 0.03);
  });

  it("attributes rotated lease turns to the account where each turn ran and drops pre-rollover turns", () => {
    const s = sandbox();
    const a = s.account("claude:a", { included_only: true });
    const b = s.account("claude:b", { included_only: true });
    for (const { id } of [a, b]) s.quota(id, { "5h": [0.1, 1], "7d": [0.1, 100] }, { now: T0 });

    const lease = s.lease(a.id, { now_ms: T0 + 1_000 });
    s.store.recordOptimisticTurnOnLease({
      lease_id: lease.lease_id,
      window_ids: ["5h", "7d"],
      delta_utilization: 0.05,
      now_ms: T0 + 10_000,
    });
    const toB = s.pick({ cli: "claude", tier: "high", nowMs: T0 + 20_000 }).candidates.find((c) => c.account_id === b.id)!;
    moveLease(s.store, lease.lease_id, toB, 4);
    near(s.view(a, T0 + 30_000).windows[0]?.optimistic_delta, 0.05);
    assert.equal(s.view(b, T0 + 30_000).windows[0]?.optimistic_delta, 0);

    // Once a's 5h window has rolled over, turns from before that no longer count.
    const rolled = T0 + 3_700_000;
    s.store.recordAccountRateLimit(a.id, { now_ms: rolled });
    const window = s.view(a, rolled).windows.find((w) => w.window_id === "5h")!;
    assert.deepEqual([window.probed_utilization, window.optimistic_delta, window.eligible], [0, 0, true]);
  });

  it("counts only this period's turns, on the last good reading, when a probe fails", () => {
    const rows: [reading: number | null, used: [probed: number, turns: number]][] = [
      [null, [0, 0.02]],
      [0.6, [0.6, 0]],
    ];
    for (const [reading, used] of rows) {
      const s = sandbox();
      const account = s.account("grok:a");
      const { lease_id } = s.lease(account.id);
      for (const [at, delta] of [[T0 - 400 * HOUR, 1], [T0 - 2 * HOUR, 0.02]] as const) {
        s.store.recordOptimisticTurnOnLease({ lease_id, window_ids: ["7d"], delta_utilization: delta, est_tokens: 0, now_ms: at });
      }
      if (reading !== null) s.quota(account.id, { "7d": [reading, 100] }, { now: T0 - HOUR });
      s.quota(account.id, { "7d": [0, null] }, { now: T0, status: "unreachable" });
      const [window] = s.view(account, T0, ["7d"]).windows;
      assert.deepEqual([window!.probed_utilization, window!.optimistic_delta], used, `after a reading of ${reading}`);
      assert.equal(window!.eligible, false);
    }
  });

  it("says why a window may not be used, or that it may", () => {
    type Reading = Parameters<ReturnType<typeof sandbox>["quota"]>;
    const rows: [id: string, Parameters<ReturnType<typeof sandbox>["account"]>[1], Reading[1][string] | null, Reading[2], RegExp | null][] = [
      ["claude:a", {}, [0.1, 100], {}, null],
      ["claude:a", {}, null, {}, /^no quota snapshot yet — run "hungry-agents probe"$/],
      ["claude:a", { collector: "manual" }, null, {}, null],
      ["claude:a", { collector: "manual", included_only: true }, null, {}, /set-quota claude:a 7d <pct>/],
      ["claude:a", {}, [0, null], { status: "auth_err", error: "expired" }, /^auth error: expired — run "hungry-agents login claude:a"$/],
      ["claude:a", {}, [0, null], { status: "unreachable" }, /^probe unreachable$/],
      ["claude:a", {}, [0.1, 100], { ageMs: 11 * MINUTE }, null],
      ["claude:a", { included_only: true }, [0.1, 100], { ageMs: 11 * MINUTE }, /^stale probe \(11m old; max 10m for included-only\)/],
      ["claude:a", {}, [0.95, 100], {}, /^window "7d" at 95.0% >= hard limit 92.0%$/],
      ["claude:a", {}, [0.8, 100], {}, /^window "7d" at 80.0% >= pace corridor 51.4% \(elapsed 40%\)$/],
      ["claude:a", {}, [0.8, -1], {}, null],
    ];
    for (const [id, more, reading, how, why] of rows) {
      const s = sandbox();
      const account = s.account(id, more);
      if (reading) s.quota(id, { "7d": reading }, { now: T0, ...how });
      const [window] = s.view(account, T0, ["7d"]).windows;
      const name = JSON.stringify([more, reading, how]);
      assert.equal(window!.eligible, why === null, `${name}: ${window!.disqualify_reason}`);
      if (why) assert.match(window!.disqualify_reason!, why, name);
    }
  });

  it("reuses one lease scan across multiple windows on the same account", () => {
    const s = sandbox();
    const account = s.account("claude:work");
    s.quota(account.id, { "5h": [1, 2], "7d": [0.5, 80] }, { now: T0 });
    s.lease(account.id, { now_ms: T0 });
    const listings = mock.method(s.store, "listAllLeases");
    const view = s.view(account, T0);
    assert.equal(view.windows.length, 2);
    assert.equal(listings.mock.callCount(), 1);
    assert.equal(view.inOverageSpendState, true);
  });
});

describe("Harness over-quota detection & quota state updates across claude, grok, agy, opencode", () => {
  it("parses relative, ISO, and wall-clock reset timestamps from quota error messages", () => {
    for (const [text, expected] of [
      ["You've hit your 5-hour limit · resets in 2h 30m", T0 + 2.5 * HOUR],
      ["Quota exceeded until 2026-12-25T21:15:00Z", Date.parse("2026-12-25T21:15:00Z")],
      ["You've hit your limit · resets 8pm (UTC)", Date.parse("2026-12-25T20:00:00Z")],
    ] as const) {
      assert.equal(parseQuotaResetFromText(text, T0), expected, text);
    }
  });

  it("reads grok and agy errors from the transcript, unless the session went on", () => {
    const s = sandbox();
    const account = s.account("agy:a");
    const failed = { type: "error", error: { type: "api_error", message: "You have exhausted your quota" } };
    const detect = (...rows: object[]) =>
      detectHarnessQuotaExhaustion({
        account,
        activeWindowIds: account.windows.map((w) => w.id),
        input: {
          event: "Stop",
          leaseId: null,
          cwd: s.tmp,
          category: "other",
          transcriptPath: writeJsonLines(join(s.tmp, "t.jsonl"), rows),
        },
        nowMs: T0,
      });
    assert.ok(detect(failed));
    assert.equal(detect(failed, { type: "PLANNER_RESPONSE" }), null);
  });

  it("registers StopFailure hooks for claude and grok plugin artifacts", () => {
    const { paths, tmp } = sandbox();
    ensureHarnessPluginArtifacts(paths);
    for (const file of [
      HARNESS_FOOTPRINT.claude.installed(paths).hooks.path,
      HARNESS_FOOTPRINT.grok.installed(paths).settings.path,
      ensureGrokProfileHooks(join(tmp, "grok-home", "hooks", "hungry-agents.json"), paths.dataDir),
    ]) {
      assert.ok(JSON.parse(readFileSync(file, "utf8")).hooks?.StopFailure, `${file} must declare StopFailure hook`);
    }
  });

  it("updates stored quota to 100%, marks the lease for rollover, and blocks paid-overage routing across all 4 harnesses", () => {
    const s = sandbox();
    s.account("claude:personal", { max_overage_usd: 200 });
    s.account("grok:work");
    s.account("agy:personal");
    s.account("opencode:cloud", {
      collector: "manual",
      windows: [
        { id: "5h", kind: "rolling", duration_hours: 5, target: 0.9, hard_limit: 0.9, pacing: "none", burst_allowance: 0 },
      ],
    });
    s.save();
    for (const { id } of s.config.accounts) s.quotaAll(id, 0.2, 3, { ageMs: MINUTE });

    const transcript = writeJsonLines(join(s.tmp, "claude-session.jsonl"), [
      apiError("You've hit your 7-day limit · resets in 4h"),
    ]);
    const reports = [
      ["claude:personal", "StopFailure", "7d", { error: "rate_limit", transcript_path: transcript }],
      ["grok:work", "StopFailure", "7d", { error: "billing_error", error_details: "Monthly spending cap reached" }],
      ["agy:personal", "Stop", "gemini-5h", { terminationReason: "ERROR", error: "RESOURCE_EXHAUSTED: You have exhausted your quota limit" }],
      ["opencode:cloud", "Stop", "5h", { sessionID: "ses_123", error: { name: "FreeUsageLimitError", message: "Usage limit reached" } }],
    ] as const;
    for (const [accountId, event, windowId, payload] of reports) {
      const lease = s.lease(accountId);
      const res = s.hook(lease.cli, event, lease.lease_id, payload);
      assert.equal(res.status, 0, res.stderr);
      if (lease.cli === "agy") assert.deepEqual(JSON.parse(res.stdout), {});
      assert.equal(s.store.getWindowQuote(accountId, windowId)?.utilization, 1, accountId);
      const spent = s.store.getLease(lease.lease_id)!;
      assert.equal(spent.state, "ROLLING_OVER", accountId);
      assert.equal(isRotationDue(spent, Date.now() + 4_000, "/nonexistent"), true, accountId);
    }

    // The message named the 7-day limit, so the 5h window is left alone.
    assert.equal(s.store.getWindowQuote("claude:personal", "5h")?.utilization, 0.2);
    // Even a paid budget does not route to an account the harness says is out.
    assert.equal(s.pick({ cli: "claude", tier: "high" }).chosen, null);
  });

  it("ignores transient 429s, 529 overloaded, a model the account may not use, and recovered errors", () => {
    const s = sandbox();
    const account = s.account("claude:personal", { included_only: true });
    const now = Date.now();
    s.quota(account.id, { "5h": [0.2, 3], "7d": [0.1, 100] }, { now });
    const lease = s.lease(account.id, { now_ms: now });
    const recovered = writeJsonLines(join(s.tmp, "recovered.jsonl"), [
      apiError("You've hit your limit"),
      { type: "assistant", message: { content: [{ type: "text", text: "Back online and done!" }] } },
    ]);

    const creditRefusal = writeJsonLines(join(s.tmp, "credits.jsonl"), [{
      ...apiError("Insufficient credits"),
      api_error: "model_requires_usage_credits",
    }]);
    const signals = [
      { event: "Stop", transcriptPath: creditRefusal },
      { event: "StopFailure", failureError: "rate_limit_error", failureDetails: "credits_required: insufficient credits" },
      {
        event: "StopFailure",
        failureError: "rate_limit",
        failureDetails: "429 Too Many Requests: input tokens per minute (ITPM) exceeded",
      },
      { event: "StopFailure", failureError: "overloaded", failureDetails: "Anthropic API overloaded (529)" },
      { event: "Stop", transcriptPath: recovered },
      // Claude Code reports this as a 429, but the account's other models still work.
      { event: "StopFailure", failureError: "rate_limit", failureDetails: "Fable 5.2 requires usage credits." },
    ] as const;
    s.save();
    const hook = s.hook("claude", "StopFailure", lease.lease_id, {
      error: { type: "rate_limit_error", code: "credits_required", message: "Insufficient credits" },
      api_error_code: "credits_required",
      api_error: "model_requires_usage_credits",
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(s.store.getLease(lease.lease_id)?.state, "ACTIVE");
    for (const signal of signals) {
      const input = { ...signal, leaseId: lease.lease_id, cwd: s.tmp };
      assert.equal(evaluateHookEvent(s.config, s.store, input, s.paths, now + 100).leaseState, "ACTIVE");
      assert.equal(s.store.getWindowQuote(account.id, "5h")?.utilization, 0.2);
    }
  });
});


it("a downgraded lease uses the lower tier's quota windows and optimistic cost", () => {
  const s = sandbox();
  const account = s.account("claude:personal");
  account.models.max!.windows = ["5h"];
  account.models.high!.windows = ["7d"];
  s.quotaAll(account.id, 0.2, 3);
  const lease = s.lease(account.id, { tier: "max", model_id: "opus" });
  s.store.updateLease(lease.lease_id, (l) => { l.model_tier = "high"; });

  const input = { event: "Stop", leaseId: lease.lease_id, cwd: s.tmp } as const;
  evaluateHookEvent(s.config, s.store, input, s.paths);
  const turn = s.store.getLease(lease.lease_id)?.turns.at(-1);
  assert.deepEqual(turn?.window_ids, ["7d"]);
  assert.equal(turn?.delta_utilization, account.models.high!.optimistic_turn_cost / 2);
  const budget = buildLeaseBudgetView(s.config, s.store, lease.lease_id);
  assert.equal(budget.tier, "max");
  assert.deepEqual(budget.windows?.map((w) => w.window_id), ["7d"]);
});
