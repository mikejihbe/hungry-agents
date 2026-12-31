import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { HungryPaths } from "../paths.js";
import { FsStateStore } from "../state/fs-store.js";
import { KILL_AFTER_MS, isProcessAlive, type LiveProcess, liveProcess } from "../state/processes.js";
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

const POLL_MS = 100;
/** How long a session gets to end, which includes killing a harness that ignores it. */
const CLOSE_MS = KILL_AFTER_MS + 3_000;

/** Windows has no signal that a session could pass on to its harness, so there both go at once. */
function signal(pid: number, name: NodeJS.Signals): void {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(pid, name);
  } catch {
    // It ended between the check and the signal.
  }
}

/** Asks a session to end, or its harness when only that is left, which `force` kills. */
function askToEnd(lease: LeaseRecord, live: LiveProcess, force: boolean): void {
  const orphaned = live.pid !== lease.pid;
  // A session kills its own harness, and one that has recorded EXITED is about to end by itself.
  if (!live.sure || (!orphaned && (force || lease.state === "EXITED"))) return;
  signal(live.pid, force ? "SIGKILL" : "SIGTERM");
}

/** Looks again before forcing: the pid may be someone else's by now. */
function endByForce(lease: LeaseRecord): LiveProcess | null {
  const live = liveProcess(lease);
  if (live) askToEnd(lease, live, true);
  return live;
}

/** Ends a session's processes, and returns the one that is left, if any. */
async function endProcesses(lease: LeaseRecord, windowClosed: boolean): Promise<LiveProcess | null> {
  let live = liveProcess(lease);
  if (live) askToEnd(lease, live, false);
  // Nothing is ending a process we did not signal, unless its window just closed.
  if (live && !live.sure && !windowClosed) return live;
  for (let waited = 0; live && waited < CLOSE_MS; waited += POLL_MS) {
    // Look again before forcing: the pid may be someone else's by now.
    if (waited >= KILL_AFTER_MS) live = endByForce(lease);
    await delay(POLL_MS);
    if (live && !isProcessAlive(live.pid)) live = liveProcess(lease);
  }
  return live;
}

/** Records that the session ended. False when it has been resumed since `lease` was read. */
function recordEnd(store: FsStateStore, lease: LeaseRecord): boolean {
  const now = store.updateLease(lease.lease_id, (l) => {
    if (l.state === "EXITED" || l.pid !== lease.pid) return;
    l.state = "EXITED";
    l.ended_at_ms = Date.now();
  });
  return !now || now.pid === lease.pid;
}

function whyNotStopped(lease: LeaseRecord, left: LiveProcess | null): string {
  if (!left) return "resumed meanwhile; close it again to end the new run";
  if (left.sure) return `pid ${left.pid} still running`;
  return `cannot tell whether pid ${left.pid} on ${lease.host} is still this session, so it was left alone`;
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

  const left = await endProcesses(lease, windowClosed);
  const stopped = !left && recordEnd(store, lease);
  if (stopped) agents.endSpawn(lease.lease_id, Date.now());
  notes.push(stopped ? "session stopped" : whyNotStopped(lease, left));
  return {
    child_lease_id: lease.lease_id,
    stopped,
    window_closed: windowClosed,
    detail: notes.join("; "),
  };
}

/** Refuses while a session under the one to close is running, or may be. */
function refuseOverLive(below: LeaseRecord[]): void {
  const live = below.map(liveProcess).filter((found) => found !== null);
  const unsure = live.filter(({ sure }) => !sure).map(({ pid }) => pid);
  const running = live.length - unsure.length;
  if (running > 0) {
    throw new Error(`Child still has ${running} running child session(s); close them first or pass force`);
  }
  if (unsure.length > 0) {
    throw new Error(
      `Cannot tell whether ${unsure.length} child session(s) of this child are still running, as pid ${unsure.join(", ")}. End those that are, or pass force to leave them and close the rest`,
    );
  }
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
      refuseOverLive(below);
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
