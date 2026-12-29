/** What each provider's own quota answer turns into. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { collectAntigravityQuota } from "../src/collectors/antigravity.js";
import { persistClaudeCredentialsBlob } from "../src/collectors/claude-oauth-refresh.js";
import { collectClaudeQuota } from "../src/collectors/claude.js";
import { collectGrokQuota } from "../src/collectors/grok.js";
import { sandbox, writeJson } from "./helpers.js";

const RESET = "2027-01-02T00:00:00Z";
const script = (body: string) => `#!${process.execPath}\n${body}`;
const read = (result: Awaited<ReturnType<typeof collectGrokQuota>>) =>
  Object.fromEntries(result.readings.map((r) => [r.window_id, [r.utilization, r.resets_at_ms]]));

describe("quota probes", () => {
  it("agy: turns what remains into what is used", async () => {
    const s = sandbox();
    const agy = s.account("agy:a");
    const buckets = [
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.75, reset_time: RESET },
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: RESET },
    ];
    const answer = JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets }] } } });
    agy.collector_options.binary = s.fakeCli("agy", script(`console.log(${JSON.stringify(answer)});`));
    const windows = read(await collectAntigravityQuota(agy));
    assert.deepEqual(windows["gemini-5h"], [0.25, Date.parse(RESET)]);
    assert.deepEqual(windows["gemini-weekly"], [0.5, Date.parse(RESET)]);

    agy.collector_options.binary = s.fakeCli("agy", script('console.error("please sign in"); process.exit(1);'));
    assert.equal((await collectAntigravityQuota(agy)).status, "auth_err");
  });

  it("grok: asks over JSON-RPC, and says when that is gone", async () => {
    const s = sandbox();
    const grok = s.account("grok:a");
    // A CLI to find, so the answer does not depend on grok being installed here.
    grok.collector_options.binary = s.fakeCli("grok", script("process.exit(1);"));
    assert.equal((await collectGrokQuota(grok)).status, "auth_err", "not signed in");
    writeJson(join(grok.profile_dir!, "grok", "auth.json"), {});
    const serve = (reply: object) =>
      s.fakeCli(
        "grok",
        script(`console.log("starting");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  console.log(JSON.stringify({ id, ...(method === "_x.ai/billing" ? ${JSON.stringify(reply)} : { result: {} }) }));
});`),
      );
    grok.collector_options.binary = serve({
      result: { config: { creditUsagePercent: 40, currentPeriod: { end: RESET } } },
    });
    assert.deepEqual(read(await collectGrokQuota(grok))["7d"], [0.4, Date.parse(RESET)]);
    serve({ error: { code: -32601, message: "no such method" } });
    assert.equal((await collectGrokQuota(grok)).status, "unsupported");
  });

  it("grok: a CLI that stops listening is a failed probe, not a crash", async () => {
    const s = sandbox();
    const grok = s.account("grok:a");
    writeJson(join(grok.profile_dir!, "grok", "auth.json"), {});
    // It answers the first request with its input already closed, so the next write finds no reader.
    grok.collector_options.binary = s.fakeCli(
      "grok",
      script(`require("node:fs").closeSync(0);
console.log(JSON.stringify({ id: 1, result: {} }));
setTimeout(() => {}, 500);`),
    );
    assert.equal((await collectGrokQuota(grok)).status, "unreachable");
  });

  it("claude: refreshes a rejected token and asks again", async () => {
    const s = sandbox();
    const claude = s.account("claude:a");
    persistClaudeCredentialsBlob(
      claude.profile_dir!,
      { claudeAiOauth: { accessToken: "old", refreshToken: "rt", expiresAt: Date.now() + 3_600_000 } },
      "file",
    );
    const usage = { utilization: 25, resets_at: RESET };
    const endpoint = mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith("/api/oauth/usage")) {
        return Response.json({ access_token: "new", refresh_token: "rt2", expires_in: 3600 });
      }
      const fresh = JSON.stringify(init?.headers).includes("Bearer new");
      return fresh ? Response.json({ five_hour: usage, seven_day: usage }) : new Response("", { status: 401 });
    });
    try {
      const result = await collectClaudeQuota(claude);
      assert.equal(result.status, "ok", result.error_msg ?? "");
      assert.deepEqual(read(result)["5h"], [0.25, Date.parse(RESET)]);
    } finally {
      endpoint.mock.restore();
    }
  });
});
