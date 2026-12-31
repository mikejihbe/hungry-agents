import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { tailLogPath, withAgentsStore } from "../src/orchestration/db.js";
import { buildSessionTree } from "../src/orchestration/session-list.js";
import { runSpawn } from "../src/orchestration/spawn.js";
import { nameHostWindow, resolveSpawnTerminalBackend, resolveTerminalBackend } from "../src/orchestration/terminal-backends/registry.js";
import { parseHandle } from "../src/orchestration/terminal-backends/types.js";
import { isProcessAlive } from "../src/state/processes.js";
import { fakeProgram, sandbox, tempDir, until, withEnv } from "./helpers.js";

const fakeRex = fakeProgram(tempDir(), "rex", readFileSync(resolve("test/fixtures/fake-rex.mjs"), "utf8"));

for (const { backend, interactive, mode, loggedUnder, closed } of [
  { backend: "hooks_only", interactive: false, mode: undefined, loggedUnder: "spawn", closed: undefined },
  { backend: "internal", interactive: true, mode: "supervised-pty", loggedUnder: "lease", closed: undefined },
  { backend: "rex", interactive: true, mode: "rex-block", loggedUnder: null, closed: { closed: true, detail: "closed Rex block" } },
] as const) {
  test(`a child on ${backend} starts, is recorded and closes`, async () => {
    const s = sandbox();
    const account = s.account("claude:work");
    s.save();
    s.quota(account.id, { "5h": [0.1, 1], "7d": [0.05, 100] });
    s.fakeCli("claude", "#!/bin/sh\nexit 0\n");
    const parent = s.lease(account.id).lease_id;
    const vars = { ...s.dirs, HOME: s.tmp, PATH: s.env["PATH"]!, HUNGRY_AGENTS_REX_BIN: fakeRex, HUNGRY_AGENTS_QUIET: "1" };
    await withEnv(vars, async () => {
      try {
        const child = await runSpawn({ parent_lease_id: parent, terminal_backend: backend, prompt: "hi", detach: true }, s.paths);
        assert.deepEqual([child.ok, child.detached, child.interactive], [true, true, interactive]);
        const row = withAgentsStore(s.paths, (agents) => agents.getSpawnByChild(child.child_lease_id!))!;
        const handle = parseHandle(row.backend_handle_json);
        assert.deepEqual([row.terminal_backend, handle["mode"]], [backend, mode]);
        const logOwner = { spawn: child.spawn_id, lease: child.child_lease_id }[loggedUnder ?? "spawn"];
        assert.equal(row.tail_log_path, loggedUnder && tailLogPath(s.paths, parent, logOwner!));
        assert.deepEqual(resolveTerminalBackend(backend).close?.(handle), closed);
        // The fake Rex reports a lease that no session runs.
        if (backend !== "rex") await until("the child to end", () => s.store.getLease(child.child_lease_id!)?.state === "EXITED");
      } finally {
        if (backend === "internal") {
          const supervisor = Number(readFileSync(join(s.paths.orchestrationDir, parent, "supervisor.pid"), "utf8"));
          process.kill(supervisor, "SIGTERM");
          await until("the supervisor to end", () => !isProcessAlive(supervisor));
        }
      }
    });
  });
}

test("a running session is listed with its Rex window", () => {
  const { store, paths, lease } = sandbox();
  const { lease_id } = lease();
  store.updateLease(lease_id, (l) => {
    l.rex_block = "block:me";
  });
  const window = (label: string) => ({ window_id: "window:1", label, layers: [{ blocks: [{ block_id: "block:me" }] }] });
  for (const [label, where] of [
    ["\u2800\u2800↳ #2 eng-1", 'work › window 1 "↳ #2 eng-1"'],
    ["Window 4be59274", "work › window 1"],
  ] as const) {
    const env = { ...process.env, HUNGRY_AGENTS_REX_BIN: fakeRex, FAKE_REX_WINDOWS_JSON: JSON.stringify([window(label)]) };
    assert.equal(buildSessionTree(store, paths, env)[0]!.where, where);
  }
});

test("inside Rex, a session names only a window that is unnamed or that we named", async () => {
  const log = join(tempDir(), "rex.log");
  const env = { HUNGRY_AGENTS_REX_BIN: fakeRex, REX_BLOCK: "block:me", REX_SERVER: "unix:///fake", FAKE_REX_LOG: log };
  assert.equal(resolveSpawnTerminalBackend(undefined, { ...process.env, ...env, HUNGRY_AGENTS_TERMINAL_BACKEND: "" }), "rex");
  for (const [label, renamedTo] of [
    ["Window 4be59274", "fix login"],
    ["before", "fix login"],
    ["\u2800\u2800↳ #2 eng-1", "\u2800\u2800↳ #2 fix login"],
    ["my own name", undefined],
  ] as const) {
    const windows = [{ window_id: "window:1", label, layers: [{ blocks: [{ block_id: "block:me" }] }] }];
    writeFileSync(log, "");
    await withEnv({ ...env, FAKE_REX_WINDOWS_JSON: JSON.stringify(windows) }, async () => nameHostWindow("fix login", "before"));
    const renames = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]).filter((args) => args.includes("rename"));
    assert.deepEqual(renames.map((args) => args.at(-1)), renamedTo ? [renamedTo] : [], label);
  }
});
