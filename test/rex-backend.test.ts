import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deliverNudgeForSpawn } from "../src/orchestration/deliver.js";
import { resolveSpawnTerminalBackend } from "../src/orchestration/terminal-backends/registry.js";
import {
  isInsideRexTerminal,
  parseRexCreationJson,
  resolveRexBinary,
  rexServerReachable,
} from "../src/orchestration/terminal-backends/rex-cli.js";
import {
  rexBackend,
  spawnChildInRex,
} from "../src/orchestration/terminal-backends/rex.js";
import { resolveHungryPaths } from "../src/paths.js";
import { SpawnRow } from "../src/orchestration/types.js";

const fakeRex = join(process.cwd(), "test", "fixtures", "fake-rex.mjs");

function makePaths(tmp: string) {
  return resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
}

function envWithFakeRex(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HUNGRY_AGENTS_REX_BIN: fakeRex,
    ...extra,
  };
}

test("isInsideRexTerminal reads Rex block context env", () => {
  assert.equal(isInsideRexTerminal({}), false);
  assert.equal(
    isInsideRexTerminal({
      REX_BLOCK: "block:01a10d99",
      REX_SERVER: "/path/socket",
    }),
    true,
  );
});

test("resolveSpawnTerminalBackend errors when Rex env set but server unreachable", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-rex-fail-"));
  const paths = makePaths(tmp);
  assert.throws(
    () =>
      resolveSpawnTerminalBackend(paths, undefined, {
        REX_BLOCK: "block:x",
        REX_SERVER: "/nonexistent/rex.sock",
        HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex",
      }),
    /rex ls.*failed/i,
  );
});

test("resolveSpawnTerminalBackend prefers explicit flag", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-rex-res-"));
  const paths = makePaths(tmp);
  assert.equal(
    resolveSpawnTerminalBackend(paths, "hooks_only", {
      REX_BLOCK: "block:x",
      REX_SERVER: "sock",
    }),
    "hooks_only",
  );
});

test("parseRexCreationJson accepts block_id shape", () => {
  const parsed = parseRexCreationJson(
    JSON.stringify({ block_id: "block:abc", session_id: "session:xyz" }),
  );
  assert.equal(parsed?.block_id, "block:abc");
  assert.equal(parsed?.session_id, "session:xyz");
});

test("parseRexCreationJson accepts rex run block_ids array", () => {
  const parsed = parseRexCreationJson(
    JSON.stringify({
      window_id: "window:01a",
      block_ids: ["block:01b"],
      revision: 51,
    }),
  );
  assert.equal(parsed?.block_id, "block:01b");
  assert.equal(parsed?.window_id, "window:01a");
});

test("resolveRexBinary finds rex on PATH when env is passed correctly", () => {
  chmodSync(fakeRex, 0o755);
  const tmp = mkdtempSync(join(tmpdir(), "ha-rex-bin-"));
  const paths = makePaths(tmp);
  const binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });
  const fakeInPath = join(binDir, "rex");
  copyFileSync(fakeRex, fakeInPath);
  chmodSync(fakeInPath, 0o755);
  const resolved = resolveRexBinary(paths, { PATH: binDir });
  assert.equal(resolved, fakeInPath);
});

test("rex backend reaches fake rex and delivers nudge", async () => {
  chmodSync(fakeRex, 0o755);
  const tmp = mkdtempSync(join(tmpdir(), "ha-rex-"));
  const paths = makePaths(tmp);
  const env = envWithFakeRex();
  assert.equal(rexServerReachable(paths, env), true);

  const spawn: SpawnRow = {
    spawn_id: "s1",
    root_lease_id: "root",
    parent_lease_id: "parent",
    child_lease_id: "child",
    spawn_seq: 1,
    terminal_backend: "rex",
    backend_handle_json: JSON.stringify({ block_id: "block:fake-rex-child" }),
    tail_log_path: null,
    created_at_ms: Date.now(),
    ended_at_ms: null,
    activity_state: null,
    activity_at_ms: null,
  };

  const prevBin = process.env.HUNGRY_AGENTS_REX_BIN;
  process.env.HUNGRY_AGENTS_REX_BIN = fakeRex;
  try {
    assert.equal(rexBackend.available(paths), true);
    const nudge = await deliverNudgeForSpawn(paths, spawn, {
      body: "continue",
      submit: true,
    });
    assert.equal(nudge.delivered, true);

    const tail = await rexBackend.readTail!(
      {
        backend_id: "rex",
        handle_json: { block_id: "block:fake-rex-child" },
      },
      5,
    );
    assert.ok(tail?.text.includes("line2"));
  } finally {
    if (prevBin === undefined) delete process.env.HUNGRY_AGENTS_REX_BIN;
    else process.env.HUNGRY_AGENTS_REX_BIN = prevBin;
  }
});

test("spawnChildInRex returns rex block handle, focuses by default, renames window, and orders after parent", () => {
  chmodSync(fakeRex, 0o755);
  const tmp = mkdtempSync(join(tmpdir(), "ha-rex-sp-"));
  const paths = makePaths(tmp);
  const leaseOut = join(tmp, "lease-out.txt");
  const logFile = join(tmp, "rex-calls.jsonl");
  const outcome = spawnChildInRex(paths, {
    argv: [process.execPath, "-e", "process.exit(0)"],
    env: envWithFakeRex({
      HUNGRY_AGENTS_LEASE_OUT_FILE: leaseOut,
      REX_BLOCK: "block:parent",
      FAKE_REX_LOG: logFile,
    }),
    cwd: tmp,
    label: "ha-test",
    windowLabel: "↳ #1 claude (claude:work)",
  });
  assert.equal(outcome.handle.backend_id, "rex");
  assert.equal(outcome.creation?.block_id, "block:fake-rex-child");
  assert.equal(outcome.creation?.window_id, "window:fake-rex-child");

  const calls = readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);

  const runCall = calls.find((c) => c.includes("run"));
  assert.ok(runCall, "expected rex run call");
  assert.ok(runCall.includes("--focus=true"), "expected --focus=true by default");
  assert.ok(
    !runCall.includes("--keep-open"),
    "interactive Rex spawn should not set --keep-open",
  );

  const renameCall = calls.find(
    (c) => c.includes("window") && c.includes("rename"),
  );
  assert.ok(
    renameCall?.includes("↳ #1 claude (claude:work)"),
    "expected rex window rename with hierarchical label",
  );

  const moveCall = calls.find(
    (c) => c.includes("window") && c.includes("move"),
  );
  assert.ok(
    moveCall?.includes("--after") && moveCall.includes("window:parent"),
    "expected rex window move --after window:parent",
  );
});