import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { collectCursorQuota } from "../src/collectors/cursor.js";
import { billGrokAccount } from "../src/config/grok-billing.js";
import { createAccount, createEmptyConfig, loadConfig, saveConfig } from "../src/config/schema.js";
import { sandbox, writeJson } from "./helpers.js";

const signedIn = () => {
  const s = sandbox();
  const auth_file = writeJson(join(s.tmp, "auth.json"), { accessToken: "fake-jwt" });
  return s.account("cursor:team", { collector_options: { auth_file } });
};
const answering = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body });

describe("Cursor", () => {
  it("defaults to Grok at max/high and Composer at medium/low, bound to the first-party pools", () => {
    const { collector, windows, models } = sandbox().account("cursor:team");
    assert.equal(collector, "cursor-dashboard");
    assert.deepEqual(windows.map((w) => w.id), ["billing-cycle", "billing-cycle-auto", "billing-cycle-api"]);
    for (const [tier, model] of [
      ["max", "grok-*-xhigh"],
      ["high", "grok-*-high"],
      ["medium", "composer-*"],
      ["low", "composer-*"],
    ] as const) {
      assert.equal(models[tier]?.model, model);
      assert.deepEqual(models[tier]?.windows, ["billing-cycle", "billing-cycle-auto"]);
    }
  });

  it("maps totalPercentUsed and the auto/api pools onto billing-cycle windows", async () => {
    const requests: Array<[url: string, auth: string | undefined]> = [];
    const answer = answering({
      billingCycleStart: "1794845793000",
      billingCycleEnd: "1797437793000",
      planUsage: { totalPercentUsed: 79.988, autoPercentUsed: 75.9, apiPercentUsed: 100 },
      spendLimitUsage: { limitType: "team" },
    });
    const res = await collectCursorQuota(signedIn(), Date.now(), (url, init) => {
      requests.push([url, init.headers["Authorization"]]);
      return answer();
    });
    assert.deepEqual([res.ok, res.status], [true, "ok"]);
    assert.deepEqual(requests, [
      ["https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage", "Bearer fake-jwt"],
    ]);
    assert.deepEqual(Object.fromEntries(res.readings.map((r) => [r.window_id, [r.utilization, r.resets_at_ms]])), {
      "billing-cycle": [0.79988, 1797437793000],
      "billing-cycle-auto": [0.759, 1797437793000],
      "billing-cycle-api": [1, 1797437793000],
    });
  });

  it("reads the usage of a grok account that signed in through Cursor", async () => {
    const s = sandbox();
    const account = s.account("grok:team");
    writeJson(join(account.profile_dir, "grok", "auth.json"), { "cursor::session": { key: "cursor-jwt" } });
    const answer = answering({ billingCycleEnd: "1797437793000", planUsage: {} });
    const auth: (string | undefined)[] = [];
    const res = await collectCursorQuota(account, Date.now(), (_url, init) => {
      auth.push(init.headers["Authorization"]);
      return answer();
    });
    assert.deepEqual([res.ok, auth], [true, ["Bearer cursor-jwt"]]);
  });

  it("gives a grok account the quota and tiers of whoever bills its sign-in, through a save", () => {
    const { paths } = sandbox();
    const config = createEmptyConfig();
    const { defaults } = config;
    const draft = createAccount({ cli: "grok", name: "team", hardLimit: 0.5, defaults, paths });
    const shape = ({ collector, windows, models }: typeof draft) => [
      collector,
      windows.map((w) => [w.id, w.hard_limit]),
      models.medium?.model,
    ];
    const onCursor = billGrokAccount(draft, true, defaults, paths);
    const expected = [
      "cursor-dashboard",
      [["billing-cycle", 0.5], ["billing-cycle-auto", 0.5], ["billing-cycle-api", 0.5]],
      "composer-*",
    ];
    assert.deepEqual(shape(onCursor), expected);
    saveConfig({ ...config, accounts: [onCursor] }, paths);
    const saved = loadConfig(paths).accounts[0]!;
    assert.deepEqual(shape(saved), expected);
    // Signing in to the same payer again keeps what the user changed.
    saved.models.medium!.model = "grok-4.6";
    assert.equal(billGrokAccount(saved, true, defaults, paths), saved);
    assert.deepEqual(shape(billGrokAccount(saved, false, defaults, paths)), shape(draft));
  });

  it("reads a pool the response leaves out as unused", async () => {
    const res = await collectCursorQuota(
      signedIn(),
      Date.now(),
      answering({ billingCycleEnd: "1797437793000", planUsage: { totalPercentUsed: 1.5 } }),
    );
    assert.deepEqual(res.readings.map((r) => [r.window_id, r.utilization]), [
      ["billing-cycle", 0.015],
      ["billing-cycle-auto", 0],
      ["billing-cycle-api", 0],
    ]);
  });

  it("fails with auth_err and makes no request when the explicit auth file has no token", async () => {
    const s = sandbox();
    const account = s.account("cursor:team", { collector_options: { auth_file: join(s.tmp, "missing.json") } });
    const res = await collectCursorQuota(account, Date.now(), () => assert.fail("must not be called"));
    assert.deepEqual([res.ok, res.status], [false, "auth_err"]);
  });

  it("reports unreachable on a malformed response", async () => {
    const res = await collectCursorQuota(signedIn(), Date.now(), answering({ unexpected: "shape" }));
    assert.deepEqual([res.ok, res.status], [false, "unreachable"]);
    assert.match(res.error_msg ?? "", /planUsage/);
  });
});
