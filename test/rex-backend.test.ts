import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { deliverNudgeForSpawn, resolveSpawnTerminalBackend } from "../src/orchestration/terminal-backends/registry.js";
import {
  isInsideRexTerminal,
  parseRexCreationJson,
  resolveRexBinary,
  rexServerReachable,
  writeRexEnvFile,
} from "../src/orchestration/terminal-backends/rex-cli.js";
import { rexBackend, spawnChildInRex } from "../src/orchestration/terminal-backends/rex.js";
import type { SpawnRow } from "../src/orchestration/types.js";
import { runSpawn } from "../src/orchestration/spawn.js";
import { resolveDistBundlePaths } from "../src/launch/harness-artifacts.js";
import { sandbox, tempDir, withEnv } from "./helpers.js";

const fakeRex = resolve("test/fixtures/fake-rex.mjs");
const useFakeRex = { HUNGRY_AGENTS_REX_BIN: fakeRex };
const insideRex = { REX_BLOCK: "block:01a10d99", REX_SERVER: "/nonexistent/rex.sock" };

test("the backend is Rex inside a Rex terminal, unless told otherwise or its server is gone", () => {
  assert.equal(isInsideRexTerminal({}), false);
  assert.equal(isInsideRexTerminal(insideRex), true);
  const { paths } = sandbox();
  const noServer = { ...insideRex, HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" };
  assert.throws(() => resolveSpawnTerminalBackend(paths, undefined, noServer), /rex ls.*failed/i);
  assert.equal(resolveSpawnTerminalBackend(paths, "hooks_only", noServer), "hooks_only");
});

test("parseRexCreationJson accepts each shape Rex has answered with", () => {
  for (const [answer, expected] of [
    [{ block_id: "block:a", session_id: "session:x" }, { block_id: "block:a", session_id: "session:x", window_id: undefined }],
    [{ window_id: "window:a", block_ids: ["block:b"], revision: 51 }, { block_id: "block:b", session_id: undefined, window_id: "window:a" }],
    [{ block: { id: "block:c" }, window: { id: "window:c" } }, { block_id: "block:c", session_id: undefined, window_id: "window:c" }],
    [{ id: "session:only" }, null],
  ] as const) {
    assert.deepEqual(parseRexCreationJson(JSON.stringify(answer)), expected);
  }
  assert.equal(parseRexCreationJson(""), null);
});

test("resolveRexBinary finds rex on the PATH it is given", () => {
  const bin = tempDir();
  copyFileSync(fakeRex, join(bin, "rex"));
  chmodSync(join(bin, "rex"), 0o755);
  assert.equal(resolveRexBinary({ PATH: bin }), join(bin, "rex"));
});

test("rex backend delivers nudges and reads the tail", async () => {
  const { paths } = sandbox();
  const handle = { block_id: "block:fake-rex-child" };
  const spawned = { terminal_backend: "rex", child_lease_id: "child", backend_handle_json: JSON.stringify(handle) } as SpawnRow;
  await withEnv(useFakeRex, async () => {
    assert.equal(rexServerReachable(paths), true);
    assert.equal(rexBackend.available(paths), true);
    assert.equal((await deliverNudgeForSpawn(paths, spawned, { body: "continue", submit: true })).delivered, true);
    assert.match(rexBackend.readTail!(paths, handle, 5) ?? "", /line2/);
  });
});

test("spawnChildInRex focuses by default, names the window and places it after its parent's", () => {
  const { paths, tmp, env } = sandbox();
  const log = join(tmp, "rex-calls.jsonl");
  const handle = spawnChildInRex(paths, {
    argv: [process.execPath, "-e", "process.exit(0)"],
    env: { ...env, ...useFakeRex, REX_BLOCK: "block:parent", FAKE_REX_LOG: log },
    cwd: tmp,
    label: "ha-test",
    windowLabel: "↳ #1 claude (claude:work)",
  });
  assert.equal(handle.block_id, "block:fake-rex-child");
  assert.equal(handle.window_id, "window:fake-rex-child");

  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  const call = (...words: string[]) => calls.find((c) => words.every((w) => c.includes(w))) ?? assert.fail(`no rex ${words.join(" ")}`);
  assert.ok(call("run").includes("--focus=true"));
  assert.ok(!call("run").includes("--keep-open"));
  assert.ok(call("window", "rename").includes("↳ #1 claude (claude:work)"));
  assert.ok(call("window", "move", "--after").includes("window:parent"));
});

test("rex-launch gives the command our environment and deletes the file", () => {
  const file = writeRexEnvFile(sandbox().paths, { ANTHROPIC_API_KEY: "a b\n'c'", UNRELATED: "no" });
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const script =
    "process.stdout.write(JSON.stringify([process.env.ANTHROPIC_API_KEY, process.env.UNRELATED ?? null])); process.exit(3)";
  const run = spawnSync(process.execPath, [resolveDistBundlePaths().rexLaunchMjs, file, process.execPath, "-e", script], {
    encoding: "utf8",
    env: {},
  });
  assert.deepEqual(JSON.parse(run.stdout), ["a b\n'c'", null]);
  assert.equal(run.status, 3);
  assert.equal(existsSync(file), false);
});

test("a Rex child that never reports in is closed, and its environment file removed", async () => {
  const s = sandbox();
  const account = s.account("claude:work");
  s.save();
  s.quota(account.id, { "5h": [0.1, 1], "7d": [0.05, 100] });
  const parent = s.lease(account.id);
  const log = join(s.tmp, "rex-calls.jsonl");
  await withEnv({ ...s.dirs, ...useFakeRex, FAKE_REX_LOG: log, FAKE_REX_SILENT: "1" }, () =>
    assert.rejects(
      runSpawn({ parent_lease_id: parent.lease_id, terminal_backend: "rex", prompt: "hi", leaseTimeoutMs: 200 }, s.paths),
      /so it was stopped/,
    ),
  );
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /"block","close","block:fake-rex-child"/);
  assert.deepEqual(readdirSync(join(s.paths.stateDir, "rex-env")), []);
});
