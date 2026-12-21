import { existsSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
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

export function supervisorSocketPath(
  paths: HungryPaths,
  rootLeaseId: string,
): string {
  return join(supervisorStateDir(paths, rootLeaseId), "supervisor.sock");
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