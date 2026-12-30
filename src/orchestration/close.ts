import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import type { LeaseRecord } from "../types.js";
import { AgentsStore, openAgentsStore } from "./db.js";
import { listDescendantLeases } from "./root-lease.js";
import { execRex, rexServerTarget } from "./terminal-backends/rex-cli.js";
import { parseHandle } from "./terminal-backends/types.js";

interface ClosedSession {
  child_lease_id: string;
  stopped: boolean;
  window_closed: boolean;
  detail: string;
}

function commandLine(pid: number): string {
  const [file, args] =
    process.platform === "win32"
      ? ["powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]]
      : ["ps", ["-p", String(pid), "-o", "command="]];
  return execFileSync(file as string, args as string[], { encoding: "utf8" }).trim();
}

/** True when `pid` is still one of our session processes, not a recycled id. */
function isSessionProcess(lease: LeaseRecord): boolean {
  if (lease.host !== hostname()) return false;
  try {
    process.kill(lease.pid, 0);
    const command = commandLine(lease.pid);
    return command.includes("session.mjs") || command.startsWith("ha:");
  } catch {
    return false;
  }
}

export function isRunning(lease: LeaseRecord): boolean {
  return lease.state !== "EXITED" && isSessionProcess(lease);
}

async function closeOne(
  store: FsStateStore,
  agents: AgentsStore,
  lease: LeaseRecord,
): Promise<ClosedSession> {
  const notes: string[] = [];
  let windowClosed = false;
  const spawn = agents.getSpawnByChild(lease.lease_id);
  const { block_id: block, borrowed } = parseHandle(spawn?.backend_handle_json ?? null);
  // A resumed session runs in the user's own shell; don't close that.
  if (spawn?.terminal_backend === "rex" && block && !borrowed) {
    const res = execRex([...rexServerTarget(process.env), "block", "close", block]);
    windowClosed = res.status === 0;
    notes.push(
      windowClosed ? "closed Rex block" : `rex block close: ${res.stderr.trim() || `exit ${res.status}`}`,
    );
  }

  // A session records EXITED just before its process ends: wait either way, signal only one still at work.
  if (isRunning(lease)) {
    try {
      process.kill(lease.pid, "SIGTERM");
    } catch {
      // exited between the check and the signal
    }
  }
  for (let i = 0; i < 50 && isSessionProcess(lease); i++) {
    await delay(100);
  }

  const stopped = !isSessionProcess(lease);
  if (stopped) {
    store.updateLease(lease.lease_id, (l) => {
      if (l.state === "EXITED") return;
      l.state = "EXITED";
      l.ended_at_ms = Date.now();
    });
    agents.endSpawn(lease.lease_id, Date.now());
  }
  notes.push(stopped ? "session stopped" : `pid ${lease.pid} still running`);
  return {
    child_lease_id: lease.lease_id,
    stopped,
    window_closed: windowClosed,
    detail: notes.join("; "),
  };
}

/** Ends a child session and its terminal window once the parent is done with it. */
export async function closeChild(
  store: FsStateStore,
  paths: HungryPaths,
  opts: {
    child_lease_id: string;
    /** Defaults to HUNGRY_AGENTS_LEASE_ID. Only an ancestor may close a child. */
    actor_lease_id?: string;
    /** Close even without a posted result, along with any children still running under it. */
    force?: boolean | undefined;
  },
): Promise<{ ok: boolean; closed: ClosedSession[] }> {
  const actor = opts.actor_lease_id ?? process.env["HUNGRY_AGENTS_LEASE_ID"];
  if (!actor) {
    throw new Error("closing a child requires HUNGRY_AGENTS_LEASE_ID");
  }
  const target = listDescendantLeases(store, actor).find(
    (l) => l.lease_id === opts.child_lease_id,
  );
  if (!target) {
    throw new Error(
      `"${opts.child_lease_id}" is not a child of this session (use the full lease id)`,
    );
  }

  const agents = openAgentsStore(paths);
  try {
    const below = listDescendantLeases(store, target.lease_id);
    if (!opts.force) {
      if (!agents.hasResultForChild(target.lease_id)) {
        throw new Error(
          "Child has not posted a result yet; pass force to close it anyway",
        );
      }
      const live = below.filter(isRunning).length;
      if (live > 0) {
        throw new Error(
          `Child still has ${live} running child session(s); close them first or pass force`,
        );
      }
    }
    const closed: ClosedSession[] = [];
    // Deepest first, so nothing is left without a parent part-way through.
    for (const lease of [...(opts.force ? below.reverse() : []), target]) {
      closed.push(await closeOne(store, agents, lease));
    }
    return { ok: closed.every((c) => c.stopped), closed };
  } finally {
    agents.close();
  }
}
