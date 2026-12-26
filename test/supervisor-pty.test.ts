import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateSocketDir, supervisorSocketPath } from "../src/orchestration/supervisor-ipc.js";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { resolveHungryPaths } from "../src/paths.js";
import { deliverNudgeForSpawn } from "../src/orchestration/deliver.js";
import {
  supervisorNudge,
  supervisorPing,
  supervisorSpawnPty,
} from "../src/orchestration/supervisor-client.js";
import { startSupervisorIpcServer } from "../src/orchestration/supervisor-server.js";
import {
  clearSupervisorPid,
  writeSupervisorPid,
} from "../src/orchestration/supervisor.js";
import { SpawnRow } from "../src/orchestration/types.js";

function makePaths(tmp: string) {
  return resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
}

test("supervisor IPC ping and PTY nudge", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-sup-"));
  const paths = makePaths(tmp);
  const root = "root-supervisor-test";
  const childLease = "child-lease-pty-1";
  const leaseOut = join(tmp, "lease-out.txt");

  writeSupervisorPid(paths, root, process.pid);
  const server = startSupervisorIpcServer(paths, root);
  try {
    assert.equal(await supervisorPing(paths, root), true);

    const fixturePath = join(
      process.cwd(),
      "test",
      "fixtures",
      "fake-pty-child.mjs",
    );

    const { pid } = await supervisorSpawnPty(paths, root, {
      argv: [process.execPath, fixturePath],
      env: {
        HUNGRY_AGENTS_LEASE_OUT_FILE: leaseOut,
        HUNGRY_AGENTS_FAKE_LEASE_ID: childLease,
      },
      cwd: tmp,
      leaseOutFile: leaseOut,
    });
    assert.ok(pid > 0);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const nudge = await supervisorNudge(paths, root, {
        child_lease_id: childLease,
        body: "wake-up",
        submit: false,
      });
      if (nudge.delivered) break;
      await delay(100);
    }

    const nudgeRes = await supervisorNudge(paths, root, {
      child_lease_id: childLease,
      body: "wake-up",
      submit: false,
    });
    assert.equal(nudgeRes.delivered, true, nudgeRes.detail);
    assert.ok(existsSync(leaseOut));

    const spawnRow: SpawnRow = {
      spawn_id: "s1",
      root_lease_id: root,
      parent_lease_id: "parent",
      child_lease_id: childLease,
      spawn_seq: 1,
      terminal_backend: "internal",
      backend_handle_json: JSON.stringify({
        child_lease_id: childLease,
        child_pid: pid,
      }),
      activity_state: null,
      activity_at_ms: null,
      tail_log_path: null,
      created_at_ms: Date.now(),
      ended_at_ms: null,
    };

    const prevRoot = process.env.HUNGRY_AGENTS_ROOT_LEASE_ID;
    process.env.HUNGRY_AGENTS_ROOT_LEASE_ID = root;
  try {
    const viaBackend = await deliverNudgeForSpawn(paths, spawnRow, {
      body: "via-backend",
    });
    assert.equal(viaBackend.delivered, true, viaBackend.detail);
  } finally {
    if (prevRoot === undefined) delete process.env.HUNGRY_AGENTS_ROOT_LEASE_ID;
    else process.env.HUNGRY_AGENTS_ROOT_LEASE_ID = prevRoot;
  }
  } finally {
    server.stop();
    clearSupervisorPid(paths, root);
    rmSync(tmp, { recursive: true, force: true });
  }
});
test("a long state path still gets a socket that fits, and a shared directory is refused", { skip: process.platform === "win32" }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-sup-long-"));
  const paths = makePaths(join(tmp, "a".repeat(80)));
  const sock = supervisorSocketPath(paths, "fb5e66f0-6d47-45d7-9ce6-7ee66cf33be0");
  assert.ok(Buffer.byteLength(sock) <= 103, sock);
  assert.equal(sock, supervisorSocketPath(paths, "fb5e66f0-6d47-45d7-9ce6-7ee66cf33be0"));
  assert.notEqual(sock, supervisorSocketPath(paths, "another-root"));

  const open = join(tmp, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  assert.throws(() => ensurePrivateSocketDir(open), /Unsafe supervisor socket directory/);
});
