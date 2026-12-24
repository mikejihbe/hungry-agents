import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveHungryPaths } from "../src/paths.js";
import { readHookReceipts, recordHookReceipt } from "../src/hooks/receipts.js";
import { checkHookReceipts } from "../src/smoke/post-spawn-validate.js";
import { observe, recordObservation } from "../src/smoke/observations.js";
import { openCodePluginCheck } from "../src/smoke/runner.js";

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), "ha-receipts-"));
  const env = {
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  };
  return { tmp, env, paths: resolveHungryPaths(env) };
}

test("matrix fails a child whose harness never called our hooks", async () => {
  const { paths } = setup();
  const silent = await checkHookReceipts(paths, "opencode", "hooks_only", "a", 0);
  assert.deepEqual(silent.map((c) => c.severity), ["fail", "fail", "fail"]);

  for (const event of ["PreToolUse", "SessionStart", "MailWatch"]) {
    recordHookReceipt(paths, "b", { event, payload_keys: [], reply_keys: [] });
  }
  const wired = await checkHookReceipts(paths, "opencode", "hooks_only", "b", 0);
  assert.deepEqual(wired.map((c) => c.severity), ["pass", "pass", "pass"]);
});

test("hook.mjs leaves a receipt when a harness calls it", () => {
  const { env, paths } = setup();
  execFileSync(
    process.execPath,
    ["dist/hook.mjs", "--harness", "opencode", "--event", "PostToolUse"],
    {
      env: { ...process.env, ...env, HUNGRY_AGENTS_LEASE_ID: "c" },
      input: JSON.stringify({ tool: "shell", args: { command: "secret-value" } }),
    },
  );
  const [receipt] = readHookReceipts(paths, "c");
  assert.ok(receipt);
  assert.equal(receipt.event, "PostToolUse");
  assert.deepEqual(receipt.payload_keys, ["args", "args.command", "tool"]);
  assert.ok(!JSON.stringify(receipt).includes("secret-value"));
});

test("offline check rejects the plugin shapes OpenCode 2 ignores", async () => {
  const { tmp } = setup();
  const good = join(tmp, "good.mjs.js");
  writeFileSync(join(tmp, "package.json"), '{"type":"module"}');
  writeFileSync(good, 'export default { id: "x", setup() {} };');
  const fn = join(tmp, "function.js");
  writeFileSync(fn, "export default async () => ({});");
  const mjs = join(tmp, "plugin.mjs");
  writeFileSync(mjs, 'export default { id: "x", setup() {} };');
  assert.equal((await openCodePluginCheck(good)).severity, "pass");
  assert.equal((await openCodePluginCheck(fn)).severity, "fail");
  assert.equal((await openCodePluginCheck(mjs)).severity, "fail");
});



test("a run reports what changed about a harness since the last one", () => {
  const { paths } = setup();
  const run = (version: string, keys: string[], severity: "pass" | "fail") =>
    recordObservation(
      paths,
      observe({
        harness: "grok",
        backend: "hooks_only",
        version,
        receipts: [{ at_ms: 0, event: "Stop", payload_keys: keys, reply_keys: [] }],
        checks: [{ id: "matrix:grok:hooks_only:hook_wake", severity, detail: "" }],
        output: "",
      }),
    );
  assert.equal(run("1", ["a"], "pass").severity, "pass");
  assert.equal(run("1", ["a"], "pass").severity, "pass");
  const drift = run("2", ["b"], "fail");
  assert.equal(drift.severity, "warn");
  assert.match(drift.detail, /version: 1 -> 2/);
  assert.match(drift.detail, /Stop payload: \+b -a/);
  assert.match(drift.detail, /hook_wake: pass -> fail/);
});
