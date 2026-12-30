import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ignoreInputErrors, PtyRegistry } from "../src/orchestration/supervisor-pty.js";
import { tailLogPath } from "../src/orchestration/db.js";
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

    // Five bytes: the text and the Enter that sends it.
    assert.equal((await supervisorNudge(paths, root, { child_lease_id, body: "wake", submit: true })).delivered, true);
    assert.match(readFileSync(tailLogPath(paths, root, child_lease_id), "utf8"), /nudge \(5 bytes\)/);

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

test("a supervisor that refuses or hangs up is an error, not a success", { skip: process.platform === "win32" }, async () => {
  const { paths } = sandbox();
  for (const [root, behave, message] of [
    ["refuses", (socket: Socket) => socket.write('{"ok":false,"error":"no such op"}\n'), /no such op/],
    ["hangs-up", (socket: Socket) => socket.end(), /closed the connection/],
  ] as const) {
    const path = supervisorSocketPath(paths, root);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const server = createServer((socket) => void socket.once("data", () => behave(socket)));
    await new Promise<void>((listening) => server.listen(path, listening));
    try {
      await assert.rejects(supervisorPing(paths, root), message);
    } finally {
      server.close();
    }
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

  const own = join(tmp, "own");
  ensurePrivateSocketDir(own);
  const someoneElse = mock.method(process as { getuid: () => number }, "getuid", () => 12345678);
  assert.throws(() => ensurePrivateSocketDir(own), /Unsafe supervisor socket directory/);
  someoneElse.mock.restore();

  const open = join(tmp, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  assert.throws(() => ensurePrivateSocketDir(open), /Unsafe supervisor socket directory/);
});

test("a failed write to a child's terminal does not end the supervisor", () => {
  const inSocket = new EventEmitter();
  ignoreInputErrors({ _agent: { inSocket } });
  // An emitter with no listener throws this.
  inSocket.emit("error", new Error("write EAGAIN"));
  // Elsewhere node-pty has no such pipe, and handles its own write errors.
  ignoreInputErrors({});
});

// Plain pipes would report no terminal, so this only passes if node-pty really started the child.
test("a supervised child gets a real terminal", async () => {
  const { paths, tmp } = sandbox();
  const out = join(tmp, "tty.txt");
  const script = `require("node:fs").writeFileSync(${JSON.stringify(out)}, String(process.stdout.isTTY))`;
  const registry = new PtyRegistry(paths, "root-tty-test");
  try {
    await registry.spawn({ argv: [process.execPath, "-e", script], env: process.env, cwd: tmp, leaseOutFile: join(tmp, "lease") });
    const written = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
    for (const deadline = Date.now() + 10_000; !written() && Date.now() < deadline; ) await delay(50);
    assert.equal(written(), "true");
  } finally {
    registry.shutdown();
  }
});
