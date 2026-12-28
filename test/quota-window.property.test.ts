/** Properties of quota windows: when they reset, how fast they may be spent, and what counts as used. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";
import { evaluateAccountQuota } from "../src/scheduler/account-quota-view.js";
import { StoreEvaluationContext } from "../src/scheduler/evaluation-context.js";
import { parseQuotaResetFromText } from "../src/scheduler/quota-signal.js";
import { computeCorridorCeiling, computeWindowTiming } from "../src/scheduler/window-math.js";
import { FsStateStore } from "../src/state/fs-store.js";
import type { WindowSpec } from "../src/types.js";
import { HOUR, sandbox } from "./helpers.js";

const NOW = Date.parse("2026-12-28T09:30:00Z");
const MINUTE = 60_000;

/** Percentages, so that limits compare exactly. */
const percent = (min: number, max: number) => fc.integer({ min, max }).map((n) => n / 100);
const spec: fc.Arbitrary<WindowSpec> = fc
  .record({
    kind: fc.constantFrom("rolling" as const, "calendar" as const),
    duration_hours: fc.integer({ min: 1, max: 24 * 60 }).map((halves) => halves / 2),
    anchor: fc.integer({ min: -1_000 * HOUR, max: 1_000 * HOUR }),
    limits: fc.tuple(percent(1, 100), percent(1, 100)),
    pacing: fc.constantFrom("none" as const, "corridor" as const),
    burst_allowance: percent(0, 100),
  })
  .map(({ anchor, limits, ...rest }) => ({
    id: "w",
    ...rest,
    anchor_iso: new Date(NOW + anchor).toISOString(),
    target: Math.min(...limits),
    hard_limit: Math.max(...limits),
  }));
/** Milliseconds from now, often right at the edge. */
const offset = fc.oneof(fc.constantFrom(-1, 0, 1), fc.integer({ min: -2_000 * HOUR, max: 2_000 * HOUR }));

// The `examples` in these files are shrunk counterexamples, each from a deliberate break in the code.
const smallest: WindowSpec = {
  id: "w",
  kind: "rolling",
  duration_hours: 0.5,
  anchor_iso: new Date(NOW).toISOString(),
  target: 0.01,
  hard_limit: 0.01,
  pacing: "none",
  burst_allowance: 0,
};

test("a window always resets in the future, no more than one period away", async () => {
  await fc.assert(
    fc.property(spec, fc.option(offset), fc.option(offset), (window, probed, resets) => {
      const at = (o: number | null) => (o === null ? null : NOW + o);
      const t = computeWindowTiming(window, NOW, at(probed), at(resets));
      assert.ok(t.resetsAtMs > NOW);
      assert.ok(t.remainingHours > 0 && t.remainingHours <= window.duration_hours);
      assert.ok(t.elapsedFraction >= 0 && t.elapsedFraction < 1);
      assert.ok(Math.abs(t.elapsedFraction + t.remainingHours / window.duration_hours - 1) < 1e-9);
    }),
    { examples: [[smallest, null, 0]] },
  );
});

test("a rolling window keeps the provider's reset until it passes, then starts afresh", async () => {
  await fc.assert(
    fc.property(spec, offset, (window, resets) => {
      const t = computeWindowTiming({ ...window, kind: "rolling" }, NOW, NOW - HOUR, NOW + resets);
      assert.equal(t.rolledOverSinceProbe, resets <= 0);
      assert.equal(t.resetsAtMs, resets > 0 ? NOW + resets : NOW + window.duration_hours * HOUR);
    }),
    { examples: [[smallest, -1], [smallest, 0]] },
  );
});

test("a calendar window repeats every period, whichever one the anchor is in", async () => {
  await fc.assert(
    fc.property(spec, fc.integer({ min: -50, max: 50 }), (window, periods) => {
      const calendar = { ...window, kind: "calendar" as const };
      const anchor = Date.parse(window.anchor_iso!) + periods * window.duration_hours * HOUR;
      assert.deepEqual(
        computeWindowTiming({ ...calendar, anchor_iso: new Date(anchor).toISOString() }, NOW, null, null),
        computeWindowTiming(calendar, NOW, null, null),
      );
    }),
    { examples: [[{ ...smallest, anchor_iso: new Date(NOW - 1).toISOString() }, 1]] },
  );
});

test("the pace ceiling rises with time, never passes the hard limit, and allows the target by the end", async () => {
  await fc.assert(
    fc.property(spec, percent(0, 100), percent(0, 100), (window, a, b) => {
      const [early, late] = [Math.min(a, b), Math.max(a, b)].map((at) => computeCorridorCeiling(window, at));
      assert.ok(early! <= late!);
      assert.ok(late! <= window.hard_limit);
      assert.ok(computeCorridorCeiling(window, 1) >= window.target);
      if (window.pacing === "none") assert.equal(early, window.hard_limit);
    }),
    { examples: [[{ ...smallest, pacing: "corridor", burst_allowance: 0.01 }, 0, 0.01]] },
  );
});

test("use is the last reading plus later turns, and an account over its ceiling is never eligible", async () => {
  const s = sandbox();
  const account = s.account("claude:work", { collector: "manual" });
  let run = 0;
  // Hours before now, so that a turn is clearly before or after the reading and the reset.
  const hoursAgo = fc.integer({ min: 0, max: 12 });
  const turn = fc.record({ ago: hoursAgo, spent: fc.integer({ min: 1, max: 30 }), mine: fc.boolean() });
  await fc.assert(
    fc.property(
      spec.map((window) => ({ ...window, kind: "rolling" as const })),
      fc.integer({ min: 0, max: 100 }),
      hoursAgo,
      fc.integer({ min: -12, max: 12 }),
      fc.array(turn, { maxLength: 6 }),
      (window, used, probedAgo, resetsIn, turns) => {
        fc.pre(resetsIn > -probedAgo); // a reading's reset is after the reading
        const store = new FsStateStore({
          ...s.paths,
          leasesDir: join(s.tmp, `leases-${run}`),
          quotasDir: join(s.tmp, `quotas-${run++}`),
        });
        const read = { window_id: "w", status: "ok" as const, latency_ms: 1 };
        store.recordAccountQuotes(account.id, [
          { ...read, account_id: account.id, probed_at_ms: NOW - probedAgo * HOUR, utilization: used / 100, resets_at_ms: NOW + resetsIn * HOUR },
        ]);
        for (const { ago, spent, mine } of turns) {
          const { lease_id } = store.createLease({
            account_id: mine ? account.id : "claude:other",
            cli: "claude",
            tier: "medium",
            pid: process.pid,
            worktree_path: s.tmp,
            grace_remaining: 4,
          });
          store.recordOptimisticTurnOnLease({
            lease_id,
            window_ids: ["w"],
            delta_utilization: spent / 100,
            now_ms: NOW - ago * HOUR,
          });
        }
        const rolledOver = resetsIn <= 0;
        // After a reset, only the current period counts, and it cannot be longer than the window.
        const since = rolledOver ? Math.max(resetsIn, -window.duration_hours) : -probedAgo;
        const later = turns.filter((t) => t.mine && -t.ago > since).reduce((sum, t) => sum + t.spent, 0);
        const expected = ((rolledOver ? 0 : used) + later) / 100;

        const view = evaluateAccountQuota(
          { ...account, windows: [window] },
          s.config.defaults,
          new StoreEvaluationContext(store),
          NOW,
        );
        const [w] = view.windows;
        assert.ok(Math.abs(w!.effective_utilization - expected) < 1e-9, `${w!.effective_utilization} != ${expected}`);
        assert.equal(w!.eligible, w!.effective_utilization < w!.corridor_ceiling);
        assert.ok(!w!.eligible || w!.effective_utilization < window.hard_limit);
      },
    ),
    {
      examples: [
        [smallest, 0, 0, 1, [{ ago: 0, spent: 1, mine: true }]],
        [smallest, 1, 1, 0, []],
      ],
    },
  );
});

test("a relative reset in an error message is read back exactly", async () => {
  const part = (max: number, ...units: string[]) => fc.tuple(fc.integer({ min: 0, max }), fc.constantFrom(...units));
  await fc.assert(
    fc.property(
      fc.constantFrom("Your limit resets in", "Retry after", "Quota exceeded. Please try again in"),
      fc.tuple(
        part(9, "d", " day", " days"),
        part(23, "h", " hr", " hours"),
        part(59, "m", " min", " minutes"),
        part(59, "s", " sec", " seconds"),
      ),
      (lead, parts) => {
        const said = parts.filter(([n]) => n > 0);
        fc.pre(said.length > 0);
        const [d, h, m, sec] = parts.map(([n]) => n);
        const wait = (((d! * 24 + h!) * 60 + m!) * 60 + sec!) * 1_000;
        assert.equal(parseQuotaResetFromText(`${lead} ${said.map((p) => p.join("")).join(" ")}.`, NOW), NOW + wait);
      },
    ),
    { examples: [["Your limit resets in", [[1, "d"], [0, "h"], [0, "m"], [0, "s"]]]] },
  );
});

test("a wall-clock reset is the next time that clock shows it", async () => {
  await fc.assert(
    fc.property(
      fc.constantFrom("UTC", "America/Chicago", "Asia/Kolkata", "Australia/Lord_Howe"),
      // From two minutes, because of the todo below, to just under a day.
      fc.integer({ min: 2, max: 24 * 60 - 1 }),
      fc.integer({ min: 0, max: 364 * 24 * 60 }),
      fc.boolean(),
      (timeZone, minutesAhead, startMinute, withDate) => {
        const now = NOW + startMinute * MINUTE;
        const at = now + minutesAhead * MINUTE;
        const show = (options: Intl.DateTimeFormatOptions, ms = at) =>
          new Intl.DateTimeFormat("en-US", { timeZone, ...options }).format(ms);
        const time = (ms: number) => show({ hour: "numeric", minute: "2-digit" }, ms);
        const date = withDate ? `${show({ month: "short", day: "numeric" })}, ` : "";
        const parsed = parseQuotaResetFromText(`resets ${date}${time(at).replace(/\s/g, "").toLowerCase()} (${timeZone})`, now);
        // When clocks go back, the same time comes round twice; the first one is right.
        assert.ok(parsed !== null && parsed > now && parsed <= at);
        assert.equal(time(parsed), time(at));
      },
    ),
    { numRuns: 60, examples: [["Australia/Lord_Howe", 2, 95_968, false], ["Asia/Kolkata", 940, 214_160, false]] },
  );
});

test("a reset less than a minute away is not put off to the next day", { todo: "nextClockTime skips a full extra minute" }, () => {
  assert.equal(parseQuotaResetFromText("resets 9:31am (UTC)", NOW + 30_000), NOW + MINUTE);
});
