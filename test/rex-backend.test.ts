import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
import { withAgentsStore } from "../src/orchestration/db.js";
import type { SpawnRow } from "../src/orchestration/types.js";
import { runSpawn } from "../src/orchestration/spawn.js";
import { resolveDistBundlePaths } from "../src/launch/harness-artifacts.js";
import { sandbox, tempDir, withEnv, fakeProgram } from "./helpers.js";

const fakeRex = fakeProgram(tempDir(), "rex", readFileSync(resolve("test/fixtures/fake-rex.mjs"), "utf8"));
const useFakeRex = { HUNGRY_AGENTS_REX_BIN: fakeRex };
const insideRex = { REX_BLOCK: "block:01a10d99", REX_SERVER: "/nonexistent/rex.sock" };

test("the backend is Rex inside a Rex terminal, unless told otherwise or its server is gone", () => {
  assert.equal(isInsideRexTerminal({}), false);
  assert.equal(isInsideRexTerminal(insideRex), true);
  const noServer = { ...insideRex, HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" };
  assert.throws(() => resolveSpawnTerminalBackend(undefined, noServer), /rex ls.*failed/i);
  assert.equal(resolveSpawnTerminalBackend("hooks_only", noServer), "hooks_only");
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
  const rex = fakeProgram(bin, "rex", "#!/bin/sh\n");
  // Windows file names ignore case, and PATHEXT spells the extension in capitals.
  assert.equal(resolveRexBinary({ PATH: bin })?.toLowerCase(), rex.toLowerCase());
});

test("rex backend delivers nudges and reads the tail", async () => {
  const { paths } = sandbox();
  const handle = { block_id: "block:fake-rex-child" };
  const spawned = { terminal_backend: "rex", child_lease_id: "child", backend_handle_json: JSON.stringify(handle) } as SpawnRow;
  await withEnv(useFakeRex, async () => {
    assert.equal(rexServerReachable(), true);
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
    windowLabel: "↳ Summarize the diff",
  });
  assert.equal(handle.block_id, "block:fake-rex-child");
  assert.equal(handle.window_id, "window:fake-rex-child");

  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  const call = (...words: string[]) => calls.find((c) => words.every((w) => c.includes(w))) ?? assert.fail(`no rex ${words.join(" ")}`);
  assert.ok(call("run").includes("--focus=true"));
  assert.ok(!call("run").includes("--keep-open"));
  assert.ok(call("window", "rename").includes("↳ Summarize the diff"));
  assert.ok(call("window", "move", "--after").includes("window:parent"));
});

test("spawnChildInRex takes focus and keep-open from the caller, then the environment", () => {
  const { paths, tmp, env } = sandbox();
  const log = join(tmp, "rex-calls.jsonl");
  const spawnWith = (more: object, vars: NodeJS.ProcessEnv = {}) => {
    const handle = spawnChildInRex(paths, {
      argv: ["true"],
      env: { ...env, ...useFakeRex, REX_BLOCK: "block:parent", FAKE_REX_LOG: log, ...vars },
      cwd: tmp,
      label: "ha-test",
      candidateAfterWindowIds: ["window:gone"],
      ...more,
    });
    assert.equal(handle["window_label"], "ha-test");
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    const run = calls.findLast((c) => c.includes("run"))!;
    return [run.includes("--focus=true"), run.includes("--keep-open"), run.includes("-s")];
  };
  const vars = { HUNGRY_AGENTS_REX_FOCUS: "no", HUNGRY_AGENTS_REX_KEEP_OPEN: "1", REX_SESSION: "session:a" };
  assert.deepEqual(spawnWith({}), [true, false, false]);
  assert.deepEqual(spawnWith({}, vars), [false, true, true]);
  assert.deepEqual(spawnWith({ focus: true, keepOpen: false }, vars), [true, false, true]);
  assert.throws(() => spawnWith({}, { HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" }), /Rex is not available/);
});

test("a child in Rex is recorded with its window, and its pane stays open when it is headless", async () => {
  const s = sandbox();
  const account = s.account("claude:work");
  s.save();
  s.quota(account.id, { "5h": [0.1, 1], "7d": [0.05, 100] });
  const parent = s.lease(account.id).lease_id;
  const log = join(s.tmp, "rex-calls.jsonl");
  const result = await withEnv({ ...s.dirs, ...useFakeRex, FAKE_REX_LOG: log, HUNGRY_AGENTS_QUIET: "1" }, () =>
    runSpawn({ parent_lease_id: parent, terminal_backend: "rex", prompt: "hi", headless: true, label: " eng-1 " }, s.paths),
  );
  assert.deepEqual([result.ok, result.detached, result.interactive, result.pid], [true, true, false, null]);
  const row = withAgentsStore(s.paths, (agents) => agents.getSpawnByChild(result.child_lease_id!))!;
  const handle = JSON.parse(row.backend_handle_json!);
  assert.deepEqual(
    [handle.mode, handle.window_id, handle.label, handle.window_label, handle.child_lease_id],
    ["rex-block", "window:fake-rex-child", "eng-1", "↳ hi", result.child_lease_id],
  );
  assert.equal(row.tail_log_path, null);
  assert.match(readFileSync(log, "utf8"), /"--keep-open"/);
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

test("a session's name goes on its window, unless someone else named it or it is split", async () => {
  const log = join(tempDir(), "rex-calls.jsonl");
  for (const [label, blocks, expected] of [
    ["Window 4be59274", ["block:me"], "Fix login"],
    ["\u2800\u2800↳ Old topic", ["block:me"], "\u2800\u2800↳ Fix login"],
    ["\u2800\u2800↳ #2 claude (claude:work)", ["block:me"], "\u2800\u2800↳ #2 Fix login"],
    ["Old name", ["block:me"], "Fix login"],
    ["My own tab", ["block:me"], null],
    ["Window 4be59274", ["block:me", "block:other"], null],
  ] as const) {
    const windows = [{ window_id: "window:1", label, layers: [{ blocks: blocks.map((block_id) => ({ block_id })) }] }];
    writeFileSync(log, "");
    await withEnv({ FAKE_REX_LOG: log, FAKE_REX_WINDOWS_JSON: JSON.stringify(windows) }, () =>
      rexBackend.name!({ ...process.env, ...useFakeRex, REX_BLOCK: "block:me" }, "Fix login", "Old name"),
    );
    const renamed = readFileSync(log, "utf8").split("\n").find((line) => line.includes('"rename"'));
    assert.equal(renamed ? (JSON.parse(renamed) as string[]).at(-1) : null, expected, label);
  }
});

for (const [name, inParentsPane, expected] of [
  ["a running session names its Rex window after itself", false, ["Fix login"]],
  ["a child in its parent's pane leaves the window alone", true, []],
] as const) {
  test(name, async () => {
    const s = sandbox();
    const claude = s.account("claude:a");
    s.save();
    s.quota(claude.id, { "5h": [0.1, 1], "7d": [0.05, 1] });
    s.fakeCli("claude", `#!${process.execPath}\nsetTimeout(() => {}, 4500);\n`);
    const log = join(s.tmp, "rex-calls.jsonl");
    writeFileSync(log, "");
    const windows = [{ window_id: "window:1", label: "Window 4be59274", layers: [{ blocks: [{ block_id: "block:me" }] }] }];
    const vars: Record<string, string> = {
      ...useFakeRex,
      REX_BLOCK: "block:me",
      HUNGRY_AGENTS_SESSION_NAME: "Fix login",
      FAKE_REX_LOG: log,
      FAKE_REX_WINDOWS_JSON: JSON.stringify(windows),
    };
    if (inParentsPane) {
      const parent = s.lease(claude.id);
      s.store.updateLease(parent.lease_id, (l) => {
        l.rex_block = "block:me";
      });
      vars["HUNGRY_AGENTS_PARENT_LEASE_ID"] = parent.lease_id;
    }
    const res = spawnSync(process.execPath, [resolve("dist/session.mjs"), "--cli", "claude", "--"], {
      env: { ...s.env, ...vars },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const renames = readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"rename"'));
    assert.deepEqual(renames.map((line) => (JSON.parse(line) as string[]).at(-1)), expected);
  });
}
