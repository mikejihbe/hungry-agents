import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractClaudeCredentials } from "../src/collectors/claude-credential-store.js";
import { renderStatusReport, type StatusAccountRow } from "../src/cli/status-view.js";
import { formatAge, stripAnsi, supportsColor } from "../src/cli/terminal.js";
import type { WindowEvaluation } from "../src/types.js";
import { sandbox } from "./helpers.js";

const NOW = Date.parse("2026-12-21T22:00:00Z");

describe("Clear quota error reasons & auth diagnostics", () => {
  it("reports auth errors clearly without blaming included_only", () => {
    const s = sandbox();
    const account = s.account("claude:personal", { included_only: true });
    const error = "Anthropic usage endpoint returned HTTP 401";
    s.quota(account.id, { "5h": [0, null], "7d": [0, null] }, { now: NOW, ageMs: 36_000, status: "auth_err", error });
    const view = s.view(account, NOW);
    assert.equal(view.probeFailClosed, true);
    for (const w of view.windows) {
      assert.equal(w.eligible, false);
      assert.match(w.disqualify_reason ?? "", /^auth error:.*HTTP 401.*hungry-agents login claude:personal/);
      assert.doesNotMatch(w.disqualify_reason ?? "", /fail-closed on included_only/i);
    }
  });

  it("preserves error details on soft-cap probe failures", () => {
    const s = sandbox();
    const account = s.account("grok:work");
    const error = "unexpected billing payload shape";
    s.quota(account.id, { "7d": [0, null] }, { now: NOW, ageMs: 120_000, status: "parse_err", error });
    const [window] = s.view(account, NOW).windows;
    assert.equal(window?.eligible, false);
    assert.equal(window?.disqualify_reason, "probe parse error: unexpected billing payload shape");
  });

  it("explains staleness clearly with human-readable durations on included_only accounts", () => {
    const s = sandbox();
    const account = s.account("claude:strict", { included_only: true });
    s.quota(account.id, { "5h": [0.2, 3] }, { now: NOW, ageMs: 7_200_000 });
    const [window] = s.view(account, NOW, ["5h"]).windows;
    assert.equal(window?.eligible, false);
    assert.match(window?.disqualify_reason ?? "", /stale probe \(2h old; max 10m for included-only\)/);
  });

  it("extracts Claude OAuth token and normalizes expiresAt (ms and seconds)", () => {
    for (const expiresAt of [1766380000000, 1766380000]) {
      assert.deepEqual(extractClaudeCredentials(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test", expiresAt } })), {
        token: "sk-ant-oat01-test",
        expiresAtMs: 1766380000000,
      });
    }
  });
});

const window = (window_id: string, more: Partial<WindowEvaluation>): WindowEvaluation => ({
  window_id,
  probed_utilization: 0,
  optimistic_delta: 0,
  effective_utilization: 0,
  corridor_ceiling: 0.9,
  hard_limit: 0.9,
  target: 0.9,
  resets_at_ms: NOW + 5 * 3_600_000,
  remaining_hours: 5,
  elapsed_fraction: 0,
  probe_age_sec: 36,
  probe_status: "ok",
  eligible: true,
  ...more,
});
const authError = (reason: string) =>
  ({ probe_status: "auth_err", eligible: false, disqualify_reason: `auth error: ${reason}` }) as const;
const row = (id: string, windows: WindowEvaluation[], more: Partial<StatusAccountRow> = {}): StatusAccountRow => ({
  id,
  cli: id.split(":")[0] as StatusAccountRow["cli"],
  enabled: true,
  included_only: true,
  max_overage_usd: null,
  overage_attributed_usd: null,
  overage_period: null,
  active_leases: 0,
  max_concurrency: null,
  local_health: null,
  tiers: ["max", "high", "medium", "low"],
  windows,
  ...more,
});
const render = (rows: StatusAccountRow[], color: boolean) => renderStatusReport(rows, { color, columns: 100 });

describe("Rich terminal status rendering", () => {
  it("formats ages into human-readable durations", () => {
    for (const [seconds, text] of [[null, "never"], [36, "36s ago"], [125, "2m ago"], [5400, "1.5h ago"], [1_485_073, "17d ago"]] as const) {
      assert.equal(formatAge(seconds), text);
    }
  });

  it("respects NO_COLOR, FORCE_COLOR, --color and --no-color", () => {
    const tty = { isTTY: true };
    const pipe = { isTTY: false };
    assert.equal(supportsColor({ stream: tty, env: { NO_COLOR: "1" } }), false);
    assert.equal(supportsColor({ stream: pipe, env: { FORCE_COLOR: "1" } }), true);
    assert.equal(supportsColor({ stream: tty, env: { FORCE_COLOR: "1" }, noColorFlag: true }), false);
    assert.equal(supportsColor({ stream: pipe, env: {}, colorFlag: true }), true);
  });

  it("deduplicates identical window errors, renders bars, and hides ANSI when color=false", () => {
    const expired = authError('Claude OAuth token expired (HTTP 401) — run "hungry-agents login claude:personal"');
    const rows = [
      row("claude:personal", [window("5h", expired), window("7d", expired)]),
      row(
        "agy:personal",
        [window("gemini-5h", { probed_utilization: 0.42, optimistic_delta: 0.03, effective_utilization: 0.45 })],
        { tags: ["personal"], active_leases: 1 },
      ),
    ];
    const plain = render(rows, false);
    assert.equal(plain, stripAnsi(plain), "plain output must have no ANSI codes");
    for (const expected of [/1 ready · 1 held \(1 auth\) · 1 active lease/, /AUTH/, /READY/, /#personal/, /45\.0%/, /\(\+3\.0%\)/]) {
      assert.match(plain, expected);
    }
    assert.equal(plain.match(/Claude OAuth token expired/g)?.length, 1);

    const colored = render(rows, true);
    assert.equal(stripAnsi(colored), plain);
    // The broken account, its track and its error are red; the ready one is green.
    for (const expected of [
      /\x1b\[1;91mclaude:personal\x1b\[0m/,
      /\x1b\[1;91mAUTH\x1b\[0m/,
      /\x1b\[1;91mauth error:\x1b\[0m\x1b\[91m Claude OAuth token expired/,
      /\x1b\[2;31m·{20}\x1b\[0m/,
      /\x1b\[1;92mREADY\x1b\[0m/,
      /\x1b\[92m█\x1b\[0m/,
      /\x1b\[1;91m1 auth\x1b\[0m/,
    ]) {
      assert.match(colored, expected);
    }
  });

  it("styles auth error lines red even on a partial account", () => {
    const colored = render(
      [
        row("claude:partial", [
          window("5h", { probed_utilization: 0.2, effective_utilization: 0.2 }),
          window("7d", authError('HTTP 401 — run "hungry-agents login claude:partial"')),
        ]),
      ],
      true,
    );
    assert.match(colored, /\x1b\[1;93mPARTIAL\x1b\[0m/);
    assert.match(colored, /\x1b\[91m↳\x1b\[0m \x1b\[1;91m7d:\x1b\[0m\x1b\[91m auth error: HTTP 401/);
  });

  it("shows a throttled account's estimate and the reason, not an error", () => {
    const estimate = window("5h", { probed_utilization: 0.25, optimistic_delta: 0.04, effective_utilization: 0.29 });
    const text = render([row("claude:personal", [estimate], { rate_limit_note: "usage probe throttled (HTTP 429)" })], false);
    for (const expected of [/READY/, /29\.0%/, /\(\+4\.0%\)/, /usage probe throttled \(HTTP 429\)/]) assert.match(text, expected);
    assert.doesNotMatch(text, /RATE-LIM/);
  });

  it("runs `hungry-agents status --cached` cleanly without SQLite ExperimentalWarning", () => {
    const s = sandbox();
    s.account("agy:personal");
    s.save();
    s.quota("agy:personal", { "gemini-5h": [0.25, 4], "gemini-weekly": [0.1, 150] }, { ageMs: 30_000 });
    const res = s.cli("status", "--cached", "--no-color");
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stderr, /ExperimentalWarning: SQLite/);
    for (const expected of [/1 ready/, /agy:personal/, /25\.0%/]) assert.match(res.stdout, expected);
  });
});
