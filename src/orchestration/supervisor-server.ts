import { mkdirSync } from "node:fs";
import { createServer, Server } from "node:net";
import { dirname } from "node:path";
import { HungryPaths } from "../paths.js";
import { supervisorStateDir } from "./supervisor.js";
import {
  ensurePrivateSocketDir,
  removeSupervisorSocket,
  SupervisorRequest,
  SupervisorResponse,
  supervisorSocketPath,
} from "./supervisor-ipc.js";
import { PtyRegistry } from "./supervisor-pty.js";

export interface SupervisorServerHandle {
  registry: PtyRegistry;
  stop(): void;
}

export function startSupervisorIpcServer(
  paths: HungryPaths,
  rootLeaseId: string,
): SupervisorServerHandle {
  mkdirSync(supervisorStateDir(paths, rootLeaseId), { recursive: true });
  const sockPath = supervisorSocketPath(paths, rootLeaseId);
  ensurePrivateSocketDir(dirname(sockPath));
  removeSupervisorSocket(paths, rootLeaseId);
  const registry = new PtyRegistry(paths, rootLeaseId);
  registry.startLeasePolling();

  const server: Server = createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const raw = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        void handleLine(raw, conn);
      }
    });

    async function handleLine(
      raw: string,
      socket: import("node:net").Socket,
    ): Promise<void> {
      let req: SupervisorRequest;
      try {
        req = JSON.parse(raw) as SupervisorRequest;
      } catch {
        reply(socket, {
          id: "",
          ok: false,
          error: "invalid JSON",
        });
        return;
      }

      try {
        const result = await dispatch(registry, req);
        reply(socket, { id: req.id, ok: true, result });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        reply(socket, { id: req.id, ok: false, error: msg });
      }
    }

    function reply(socket: import("node:net").Socket, res: SupervisorResponse): void {
      socket.write(JSON.stringify(res) + "\n");
    }
  });

  server.listen(sockPath);

  return {
    registry,
    stop() {
      registry.shutdown();
      server.close();
      removeSupervisorSocket(paths, rootLeaseId);
    },
  };
}

async function dispatch(
  registry: PtyRegistry,
  req: SupervisorRequest,
): Promise<Record<string, unknown>> {
  switch (req.op) {
    case "ping":
      return { pong: true };
    case "spawn_pty": {
      if (!req.argv?.length) throw new Error("spawn_pty requires argv");
      if (!req.lease_out_file) {
        throw new Error("spawn_pty requires lease_out_file");
      }
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (req.env) {
        for (const [k, v] of Object.entries(req.env)) {
          env[k] = v;
        }
      }
      const spawned = await registry.spawn({
        argv: req.argv,
        env,
        cwd: req.cwd ?? process.cwd(),
        leaseOutFile: req.lease_out_file,
      });
      return {
        pid: spawned.pid,
        session_id: spawned.sessionId,
        mode: spawned.mode,
      };
    }
    case "nudge": {
      const child = req.child_lease_id?.trim();
      if (!child) throw new Error("nudge requires child_lease_id");
      if (!req.body) throw new Error("nudge requires body");
      return registry.nudge(child, req.body, req.submit);
    }
    case "session_status": {
      const child = req.child_lease_id?.trim();
      if (!child) throw new Error("session_status requires child_lease_id");
      return { active: registry.hasSession(child) };
    }
    default:
      throw new Error(`unknown op ${(req as SupervisorRequest).op}`);
  }
}