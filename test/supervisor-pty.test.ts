import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  clearSupervisorPid,
  ensurePrivateSocketDir,
  startSupervisorIpcServer,
  supervisorNudge,
  supervisorPing,
  supervisorSocketPath,
  supervisorSpawnPty,
  writeSupervisorPid,
} from "../src/orchestration/supervisor.js";
import { deliverNudgeForSpawn } from "../src/orchestration/terminal-backends/registry.js";
import type { SpawnRow } from "../src/orchestration/types.js";
import { resolveHungryPaths } from "../src/paths.js";
import { sandbox, tempDir, withEnv } from "./helpers.js";

test("supervisor IPC ping and PTY nudge", async () => {
  const { paths, tmp } = sandbox();
  const root = "root-supervisor-test";
  const child_lease_id = "child-lease-pty-1";
  const leaseOutFile = join(tmp, "lease-out.txt");
  writeSupervisorPid(paths, root);
  const server = startSupervisorIpcServer(paths, root);
  try {
    assert.equal(await supervisorPing(paths, root), true);
    const child_pid = await supervisorSpawnPty(paths, root, {
      argv: [process.execPath, resolve("test/fixtures/fake-pty-child.mjs")],
      env: { HUNGRY_AGENTS_LEASE_OUT_FILE: leaseOutFile, HUNGRY_AGENTS_FAKE_LEASE_ID: child_lease_id },
      cwd: tmp,
      leaseOutFile,
    });
    assert.ok(child_pid > 0);

    // It can be nudged once it has said which lease it holds.
    const nudge = () => supervisorNudge(paths, root, { child_lease_id, body: "wake-up", submit: false });
    let res = await nudge();
    for (const deadline = Date.now() + 5000; !res.delivered && Date.now() < deadline; res = await nudge()) await delay(100);
    assert.equal(res.delivered, true, res.detail);
    assert.ok(existsSync(leaseOutFile));

    const spawned = {
      terminal_backend: "internal",
      child_lease_id,
      backend_handle_json: JSON.stringify({ child_lease_id, child_pid }),
    } as SpawnRow;
    const viaBackend = await withEnv({ HUNGRY_AGENTS_ROOT_LEASE_ID: root }, () =>
      deliverNudgeForSpawn(paths, spawned, { body: "via-backend" }),
    );
    assert.equal(viaBackend.delivered, true, viaBackend.detail);
  } finally {
    server.stop();
    clearSupervisorPid(paths, root);
  }
});

test("a long state path still gets a socket that fits, and a shared directory is refused", { skip: process.platform === "win32" }, () => {
  const tmp = tempDir();
  const paths = resolveHungryPaths({ HUNGRY_AGENTS_STATE_DIR: join(tmp, "a".repeat(80)) });
  const root = "fb5e66f0-6d47-45d7-9ce6-7ee66cf33be0";
  const socket = supervisorSocketPath(paths, root);
  assert.ok(Buffer.byteLength(socket) <= 103, socket);
  assert.equal(socket, supervisorSocketPath(paths, root));
  assert.notEqual(socket, supervisorSocketPath(paths, "another-root"));

  const open = join(tmp, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  assert.throws(() => ensurePrivateSocketDir(open), /Unsafe supervisor socket directory/);
});
