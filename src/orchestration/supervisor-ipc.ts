import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { HungryPaths } from "../paths.js";
import { supervisorStateDir } from "./supervisor.js";

export type SupervisorOp =
  | "ping"
  | "spawn_pty"
  | "nudge"
  | "session_status";

export interface SupervisorRequest {
  id: string;
  op: SupervisorOp;
  argv?: string[];
  env?: Record<string, string>;
  cwd?: string;
  lease_out_file?: string;
  child_lease_id?: string;
  body?: string;
  submit?: boolean;
}

export interface SupervisorResponse {
  id: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

/** A Unix socket path must fit in 104 bytes on macOS (108 on Linux), with its NUL. */
const MAX_SOCKET_PATH_BYTES = 103;

/**
 * Beside the root session's state when that fits. A home directory plus a lease
 * id often does not, so otherwise a short per-user directory under /tmp, named
 * from the long path so every process computes the same one.
 */
export function supervisorSocketPath(
  paths: HungryPaths,
  rootLeaseId: string,
): string {
  const beside = join(supervisorStateDir(paths, rootLeaseId), "supervisor.sock");
  if (process.platform === "win32" || Buffer.byteLength(beside) <= MAX_SOCKET_PATH_BYTES) {
    return beside;
  }
  const name = createHash("sha256").update(beside).digest("hex").slice(0, 16);
  return join(shortSocketDir(), `${name}.sock`);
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

export function removeSupervisorSocket(
  paths: HungryPaths,
  rootLeaseId: string,
): void {
  const sock = supervisorSocketPath(paths, rootLeaseId);
  if (existsSync(sock)) unlinkSync(sock);
}

export function supervisorRequest(
  paths: HungryPaths,
  rootLeaseId: string,
  req: Omit<SupervisorRequest, "id"> & { id?: string },
  timeoutMs = 8000,
): Promise<SupervisorResponse> {
  const sockPath = supervisorSocketPath(paths, rootLeaseId);
  const id = req.id ?? crypto.randomUUID();
  const payload: SupervisorRequest = { ...req, id };
  const line = JSON.stringify(payload) + "\n";

  return new Promise((resolve, reject) => {
    if (dirname(sockPath) === shortSocketDir()) ensurePrivateSocketDir(dirname(sockPath));
    const conn = createConnection(sockPath);
    let buf = "";
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error(`supervisor IPC timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    conn.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const raw = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      clearTimeout(timer);
      conn.end();
      try {
        resolve(JSON.parse(raw) as SupervisorResponse);
      } catch (e) {
        reject(e);
      }
    });

    conn.on("connect", () => {
      conn.write(line);
    });
  });
}