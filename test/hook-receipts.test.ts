import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readHookReceipts, recordHookReceipt } from "../src/hooks/receipts.js";
import { buildMatrixSpawnPrompt, checkHookReceipts } from "../src/smoke/post-spawn-validate.js";
import { observe, recordObservation } from "../src/smoke/observations.js";
import { openCodePluginCheck } from "../src/smoke/runner.js";
import { sandbox, tempDir } from "./helpers.js";

test("matrix fails a child whose harness never called our hooks", async () => {
  const { paths } = sandbox();
  const child = { paths, harness: "opencode", backend: "hooks_only", timeoutMs: 0 } as const;
  const silent = await checkHookReceipts({ ...child, childLeaseId: "a" });
  assert.deepEqual(silent.map((c) => c.severity), ["fail", "fail", "fail"]);

  for (const event of ["PreToolUse", "SessionStart", "MailWatch"]) {
    recordHookReceipt(paths, "b", { event, payload_keys: [], reply_keys: [] });
  }
  const wired = await checkHookReceipts({ ...child, childLeaseId: "b" });
  assert.deepEqual(wired.map((c) => c.severity), ["pass", "pass", "pass"]);
});

test("hook.mjs leaves a receipt when a harness calls it", () => {
  const { hook, paths } = sandbox();
  hook("opencode", "PostToolUse", "c", { tool: "shell", args: { command: "secret-value" } });
  const [receipt] = readHookReceipts(paths, "c");
  assert.ok(receipt);
  assert.equal(receipt.event, "PostToolUse");
  assert.deepEqual(receipt.payload_keys, ["args", "args.command", "tool"]);
  assert.ok(!JSON.stringify(receipt).includes("secret-value"));
});

test("offline check rejects the plugin shapes OpenCode 2 ignores", async () => {
  const tmp = tempDir();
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
  const { paths } = sandbox();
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

test("the matrix prompt asks for the marker and a posted result", () => {
  const prompt = buildMatrixSpawnPrompt("grok", "rex");
  for (const expected of [/SMOKED-grok/, /grok\/rex/, /agents post --kind result/]) assert.match(prompt, expected);
});
