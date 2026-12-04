import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { collectCursorQuota } from "../src/collectors/cursor.js";
import { DEFAULT_CONFIG_VALUES } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { resolveHungryPaths } from "../src/paths.js";
import { AccountSpec } from "../src/types.js";

function cursorAccount(overrides: Partial<AccountSpec> = {}): AccountSpec {
  const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-"));
  const paths = resolveHungryPaths(
    {
      HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
      HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
      HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    },
    "darwin",
    tmp,
  );
  const account = buildDefaultAccountSpec({
    cli: "cursor",
    name: "team",
    defaults: { ...DEFAULT_CONFIG_VALUES },
    paths,
  });
  return { ...account, ...overrides };
}

describe("Cursor harness defaults", () => {
  it("defaults to Grok at max/high and Composer at medium/low, bound to the first-party pools", () => {
    const account = cursorAccount();
    assert.equal(account.collector, "cursor-dashboard");
    assert.deepEqual(
      account.windows.map((w) => w.id),
      ["billing-cycle", "billing-cycle-auto", "billing-cycle-api"],
    );
    assert.equal(account.models.max?.model, "grok-4.7-xhigh");
    assert.equal(account.models.high?.model, "grok-4.7-high");
    assert.equal(account.models.medium?.model, "composer-2.5");
    assert.equal(account.models.low?.model, "composer-2.5");
    for (const tier of ["max", "high", "medium", "low"] as const) {
      assert.deepEqual(account.models[tier]?.windows, [
        "billing-cycle",
        "billing-cycle-auto",
      ]);
    }
  });
});

describe("Cursor dashboard collector", () => {
  it("maps totalPercentUsed and the auto/api pools onto billing-cycle windows", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-"));
    try {
      const authFile = join(tmp, "auth.json");
      writeFileSync(authFile, JSON.stringify({ accessToken: "fake-jwt" }));
      const account = cursorAccount({
        collector_options: { auth_file: authFile },
      });

      let requestedUrl: string | null = null;
      let requestedAuth: string | null = null;
      const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
        requestedUrl = url;
        requestedAuth = init.headers.Authorization ?? null;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            billingCycleStart: "1794845793000",
            billingCycleEnd: "1797437793000",
            planUsage: {
              totalPercentUsed: 79.988,
              autoPercentUsed: 75.9,
              apiPercentUsed: 100,
            },
            spendLimitUsage: { limitType: "team" },
          }),
        };
      };

      const res = await collectCursorQuota(account, Date.now(), fetchImpl);
      assert.equal(res.ok, true);
      assert.equal(res.status, "ok");
      assert.equal(requestedUrl, "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage");
      assert.equal(requestedAuth, "Bearer fake-jwt");

      const byId = new Map(res.readings.map((r) => [r.window_id, r]));
      assert.equal(byId.get("billing-cycle")?.utilization, 79.988);
      assert.equal(byId.get("billing-cycle-auto")?.utilization, 75.9);
      assert.equal(byId.get("billing-cycle-api")?.utilization, 100);
      for (const reading of res.readings) {
        assert.equal(reading.resets_at_ms, 1797437793000);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails with auth_err and makes no request when the explicit auth file has no token", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-"));
    try {
      const authFile = join(tmp, "missing-auth.json");
      const account = cursorAccount({
        collector_options: { auth_file: authFile },
      });
      let fetchCalled = false;
      const fetchImpl = async () => {
        fetchCalled = true;
        throw new Error("must not be called");
      };
      const res = await collectCursorQuota(account, Date.now(), fetchImpl);
      assert.equal(fetchCalled, false);
      assert.equal(res.ok, false);
      assert.equal(res.status, "auth_err");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports unreachable on a malformed response", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-"));
    try {
      const authFile = join(tmp, "auth.json");
      writeFileSync(authFile, JSON.stringify({ accessToken: "fake-jwt" }));
      const account = cursorAccount({
        collector_options: { auth_file: authFile },
      });
      const fetchImpl = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ unexpected: "shape" }),
      });
      const res = await collectCursorQuota(account, Date.now(), fetchImpl);
      assert.equal(res.ok, false);
      assert.equal(res.status, "unreachable");
      assert.match(res.error_msg ?? "", /planUsage/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});