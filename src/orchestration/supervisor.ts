import { unsignedEnv } from "../harness/account-home.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { HungryPaths } from "../paths.js";
import type { DistBundlePaths } from "../launch/harness-artifacts.js";
import { isProcessAlive } from "../state/processes.js";
import { type PtySpawnParams, PtyRegistry } from "./supervisor-pty.js";
import type { TerminalNudgeResult } from "./terminal-backends/types.js";

/*
 * One background process per root session owns the PTYs of its children. The
 * CLI asks it to start or nudge a child over a Unix socket, one JSON object
 * per line each way.
 */

type SupervisorRequest =
  | { op: "ping" }
  | ({ op: "spawn_pty" } & PtySpawnParams)
  | { op: "nudge"; child_lease_id: string; body: string; submit?: boolean };

type SupervisorResponse = { ok: true; result: unknown } | { ok: false; error: string };

function stateDir(paths: HungryPaths, rootLeaseId: string): string {
  return join(paths.orchestrationDir, rootLeaseId);
}

function pidFile(paths: HungryPaths, rootLeaseId: string): string {
  return join(stateDir(paths, rootLeaseId), "supervisor.pid");
}

export function isSupervisorAlive(paths: HungryPaths, rootLeaseId: string): boolean {
  try {
    const pid = Number(readFileSync(pidFile(paths, rootLeaseId), "utf8"));
    return Number.isInteger(pid) && pid > 0 && isProcessAlive(pid);
  } catch {
    return false;
  }
}

export function writeSupervisorPid(paths: HungryPaths, rootLeaseId: string): void {
  mkdirSync(stateDir(paths, rootLeaseId), { recursive: true });
  writeFileSync(pidFile(paths, rootLeaseId), `${process.pid}\n`, "utf8");
}

export function clearSupervisorPid(paths: HungryPaths, rootLeaseId: string): void {
  rmSync(pidFile(paths, rootLeaseId), { force: true });
}

/** A Unix socket path must fit in 104 bytes on macOS (108 on Linux), with its NUL. */
const MAX_SOCKET_PATH_BYTES = 103;

/**
 * Beside the root session's state when that fits. A home directory plus a lease
 * id often does not, so otherwise a short per-user directory under /tmp, named
 * from the long path so every process computes the same one.
 */
export function supervisorSocketPath(paths: HungryPaths, rootLeaseId: string): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\hungry-agents-${pipeName(stateDir(paths, rootLeaseId))}`;
  const beside = join(stateDir(paths, rootLeaseId), "supervisor.sock");
  if (Buffer.byteLength(beside) <= MAX_SOCKET_PATH_BYTES) return beside;
  const name = createHash("sha256").update(beside).digest("hex").slice(0, 16);
  return join(shortSocketDir(), `${name}.sock`);
}

/** Pipe names are shared by every user, so this one is random and kept with the session's state. */
function pipeName(dir: string): string {
  const file = join(dir, "supervisor.pipe");
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(file, randomUUID(), { flag: "wx" });
  } catch {
    // another process named it first
  }
  return readFileSync(file, "utf8");
}

function shortSocketDir(): string {
  return `/tmp/hungry-agents-${process.getuid?.() ?? "user"}`;
}

/**
 * Create the socket's directory, or check it. /tmp is shared, and requests carry
 * a child's environment, so a directory another user could write to is refused.
 */
export function ensurePrivateSocketDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const found = lstatSync(dir);
  const uid = process.getuid?.();
  if (!found.isDirectory() || (uid !== undefined && found.uid !== uid) || (found.mode & 0o022) !== 0) {
    throw new Error(`Unsafe supervisor socket directory ${dir}: remove it and try again`);
  }
}

/** Calls back with each complete line that arrives. */
function onLines(socket: NodeJS.ReadableStream, handle: (line: string) => void): void {
  let buffered = "";
  socket.on("data", (chunk) => {
    const lines = (buffered + chunk.toString()).split("\n");
    buffered = lines.pop()!;
    lines.forEach(handle);
  });
}

function request<Result>(
  paths: HungryPaths,
  rootLeaseId: string,
  payload: SupervisorRequest,
  timeoutMs = 8000,
): Promise<Result> {
  const socketPath = supervisorSocketPath(paths, rootLeaseId);
  return new Promise((resolve, reject) => {
    if (dirname(socketPath) === shortSocketDir()) ensurePrivateSocketDir(dirname(socketPath));
    const conn = createConnection(socketPath);
    conn.setTimeout(timeoutMs, () => conn.destroy(new Error(`supervisor IPC timed out after ${timeoutMs}ms`)));
    conn.on("error", reject);
    conn.on("close", () => reject(new Error("supervisor closed the connection without a reply")));
    conn.on("connect", () => conn.write(JSON.stringify(payload) + "\n"));
    onLines(conn, (line) => {
      const res = JSON.parse(line) as SupervisorResponse;
      if (res.ok) resolve(res.result as Result);
      else reject(new Error(res.error));
      conn.end();
    });
  });
}

export async function supervisorPing(paths: HungryPaths, rootLeaseId: string): Promise<boolean> {
  return request(paths, rootLeaseId, { op: "ping" });
}

export async function supervisorSpawnPty(
  paths: HungryPaths,
  rootLeaseId: string,
  params: PtySpawnParams,
): Promise<number> {
  const pid = await request<number>(paths, rootLeaseId, { op: "spawn_pty", ...params }, 15_000);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("supervisor returned invalid pid");
  return pid;
}

export async function supervisorNudge(
  paths: HungryPaths,
  rootLeaseId: string,
  input: { child_lease_id: string; body: string; submit?: boolean },
): Promise<TerminalNudgeResult> {
  if (!isSupervisorAlive(paths, rootLeaseId)) return { delivered: false, detail: "supervisor is not running" };
  return request(paths, rootLeaseId, { op: "nudge", ...input });
}

async function answer(registry: PtyRegistry, req: SupervisorRequest): Promise<unknown> {
  switch (req.op) {
    case "ping":
      return true;
    case "spawn_pty":
      return registry.spawn({ ...req, env: { ...unsignedEnv(), ...req.env } });
    case "nudge":
      return registry.nudge(req.child_lease_id, req.body, req.submit);
    default:
      throw new Error(`unknown op ${(req as { op: string }).op}`);
  }
}

export function startSupervisorIpcServer(paths: HungryPaths, rootLeaseId: string): { stop(): void } {
  const socketPath = supervisorSocketPath(paths, rootLeaseId);
  // A Windows pipe is not a file: there is no directory to check, and nothing left behind.
  const isFile = process.platform !== "win32";
  if (isFile) {
    ensurePrivateSocketDir(dirname(socketPath));
    rmSync(socketPath, { force: true });
  }
  const registry = new PtyRegistry(paths, rootLeaseId);
  const server = createServer((conn) => {
    const reply = async (line: string) => {
      let res: SupervisorResponse;
      try {
        res = { ok: true, result: await answer(registry, JSON.parse(line) as SupervisorRequest) };
      } catch (err) {
        res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      conn.write(JSON.stringify(res) + "\n");
    };
    onLines(conn, (line) => void reply(line));
  }).listen(socketPath);
  return {
    stop() {
      registry.shutdown();
      server.close();
      if (isFile) rmSync(socketPath, { force: true });
    },
  };
}

/** Node alone can take seconds to start on a loaded machine. */
const SUPERVISOR_START_MS = 30_000;

export async function ensureSupervisor(
  paths: HungryPaths,
  rootLeaseId: string,
  bundles: DistBundlePaths,
): Promise<void> {
  if (isSupervisorAlive(paths, rootLeaseId)) return;
  spawn(bundles.nodeExecPath, [bundles.cliMjs, "supervise", "--root-lease", rootLeaseId], {
    detached: true,
    stdio: "ignore",
  }).unref();
  for (const deadline = Date.now() + SUPERVISOR_START_MS; Date.now() < deadline; ) {
    if (isSupervisorAlive(paths, rootLeaseId)) return;
    await delay(100);
  }
  throw new Error(`Supervisor for root lease ${rootLeaseId} did not start within ${SUPERVISOR_START_MS / 1000}s`);
}

export function runSupervisorMain(paths: HungryPaths, rootLeaseId: string): void {
  const server = startSupervisorIpcServer(paths, rootLeaseId);
  // Whoever sees the pid connects at once, so it is written only when we are listening.
  writeSupervisorPid(paths, rootLeaseId);
  process.on("exit", () => {
    server.stop();
    clearSupervisorPid(paths, rootLeaseId);
  });
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.stderr.write(
    `[hungry-agents] Supervisor active for root lease ${rootLeaseId.slice(0, 8)}… (pid ${process.pid})\n`,
  );
}
